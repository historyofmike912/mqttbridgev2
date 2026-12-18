'use strict';
/**
 * Generate test PKI into test/certs/generated/ with the openssl CLI:
 *   ca.{key,crt}            test CA
 *   server.{key,crt}        SAN DNS:localhost, IP:127.0.0.1 (signed by ca)
 *   client.{key,crt}        CN=nf-test-client (signed by ca), for mTLS
 *   expired.{key,crt}       server cert (SAN localhost/127.0.0.1) that expired in 2020 (signed by ca)
 *   mismatch.{key,crt}      server cert for SAN wrong.example only (signed by ca)
 *   wrongca.{key,crt}       a different CA
 *   wrongca-server.{key,crt} server cert (SAN localhost/127.0.0.1) signed by wrongca
 *   wrongca-client.{key,crt} client cert signed by wrongca
 *
 * Usage: `node test/certs/gen.js [--force]`, or `const { ensureCerts } = require('./gen'); const certs = ensureCerts();`
 * Node's crypto cannot create X.509 certificates, so openssl is required; hasOpenssl() lets tests skip.
 * Generation is atomic (temp dir + rename) so parallel test workers can call it safely.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OUT = path.join(__dirname, 'generated');
const FILES = ['ca', 'server', 'client', 'expired', 'mismatch', 'wrongca', 'wrongca-server', 'wrongca-client'];

function hasOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

function ssl(args, cwd) {
  execFileSync('openssl', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
}

function complete(dir) {
  return FILES.every((f) => fs.existsSync(path.join(dir, `${f}.crt`)) && fs.existsSync(path.join(dir, `${f}.key`)));
}

function genKey(dir, name) {
  ssl(['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', `${name}.key`], dir);
}

function genCa(dir, name, cn) {
  genKey(dir, name);
  ssl(['req', '-x509', '-new', '-key', `${name}.key`, '-sha256', '-days', '3650', '-subj', `/CN=${cn}`,
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', `${name}.crt`], dir);
}

function genLeaf(dir, name, ca, cn, san, usage) {
  genKey(dir, name);
  ssl(['req', '-new', '-key', `${name}.key`, '-subj', `/CN=${cn}`, '-out', `${name}.csr`], dir);
  const ext = [
    'basicConstraints=CA:FALSE',
    `extendedKeyUsage=${usage}`,
    ...(san ? [`subjectAltName=${san}`] : []),
  ].join('\n');
  fs.writeFileSync(path.join(dir, `${name}.ext`), ext + '\n');
  ssl(['x509', '-req', '-in', `${name}.csr`, '-CA', `${ca}.crt`, '-CAkey', `${ca}.key`, '-CAcreateserial', '-sha256', '-days', '825',
    '-extfile', `${name}.ext`, '-out', `${name}.crt`], dir);
}

function genExpired(dir, name, ca, san) {
  genKey(dir, name);
  ssl(['req', '-new', '-key', `${name}.key`, '-subj', '/CN=localhost', '-out', `${name}.csr`], dir);
  // `openssl ca` is the only portable way (OpenSSL 3.0) to back-date a certificate.
  const db = path.join(dir, 'ca-db');
  fs.mkdirSync(db, { recursive: true });
  fs.writeFileSync(path.join(db, 'index.txt'), '');
  fs.writeFileSync(path.join(db, 'serial'), '1000\n');
  const conf = `
[ ca ]
default_ca = test_ca
[ test_ca ]
dir = ${db}
database = $dir/index.txt
serial = $dir/serial
new_certs_dir = $dir
certificate = ${path.join(dir, `${ca}.crt`)}
private_key = ${path.join(dir, `${ca}.key`)}
default_md = sha256
policy = pol
unique_subject = no
copy_extensions = none
x509_extensions = ext
[ pol ]
commonName = supplied
[ ext ]
basicConstraints = CA:FALSE
extendedKeyUsage = serverAuth
subjectAltName = ${san}
`;
  fs.writeFileSync(path.join(dir, 'ca.cnf'), conf);
  ssl(['ca', '-batch', '-config', 'ca.cnf', '-in', `${name}.csr`, '-out', `${name}.crt`, '-notext',
    '-startdate', '20190101000000Z', '-enddate', '20200101000000Z'], dir);
}

/**
 * Ensure the PKI exists; returns absolute paths and PEM contents.
 * @param {{force?: boolean}} [o]
 */
function ensureCerts(o = {}) {
  if (o.force && fs.existsSync(OUT)) fs.rmSync(OUT, { recursive: true, force: true });
  if (!complete(OUT)) {
    if (!hasOpenssl()) throw new Error('openssl CLI not found; cannot generate test certificates');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-mqtt-certs-'));
    const SAN = 'DNS:localhost,IP:127.0.0.1';
    genCa(tmp, 'ca', 'nf-mqtt-bridge test CA');
    genLeaf(tmp, 'server', 'ca', 'localhost', SAN, 'serverAuth');
    genLeaf(tmp, 'client', 'ca', 'nf-test-client', null, 'clientAuth');
    genLeaf(tmp, 'mismatch', 'ca', 'wrong.example', 'DNS:wrong.example', 'serverAuth');
    genExpired(tmp, 'expired', 'ca', SAN);
    genCa(tmp, 'wrongca', 'some other CA');
    genLeaf(tmp, 'wrongca-server', 'wrongca', 'localhost', SAN, 'serverAuth');
    genLeaf(tmp, 'wrongca-client', 'wrongca', 'nf-test-client', null, 'clientAuth');
    const stage = `${OUT}.tmp-${process.pid}-${Date.now()}`;
    fs.mkdirSync(stage, { recursive: true });
    for (const f of FILES) for (const ext of ['crt', 'key']) fs.copyFileSync(path.join(tmp, `${f}.${ext}`), path.join(stage, `${f}.${ext}`));
    fs.rmSync(tmp, { recursive: true, force: true });
    try {
      fs.renameSync(stage, OUT);
    } catch (e) {
      // another worker won the race
      fs.rmSync(stage, { recursive: true, force: true });
      if (!complete(OUT)) throw e;
    }
  }
  const out = { dir: OUT };
  for (const f of FILES) {
    const key = f.replace(/-([a-z])/g, (m, c) => c.toUpperCase());
    out[key] = {
      certPath: path.join(OUT, `${f}.crt`),
      keyPath: path.join(OUT, `${f}.key`),
      cert: fs.readFileSync(path.join(OUT, `${f}.crt`), 'utf8'),
      key: fs.readFileSync(path.join(OUT, `${f}.key`), 'utf8'),
    };
  }
  return out;
}

module.exports = { ensureCerts, hasOpenssl, OUT };

if (require.main === module) {
  const c = ensureCerts({ force: process.argv.includes('--force') });
  process.stdout.write(`certificates in ${c.dir}\n`);
}
