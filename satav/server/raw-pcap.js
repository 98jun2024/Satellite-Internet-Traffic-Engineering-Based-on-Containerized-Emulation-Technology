"use strict";
// 从 veth1 的 pcap 还原 raw MPEG-TS，再算 raw 帧数。
// 这样 normal 模式可以继续用 discardcorrupt 看 HLS，同时保留网络层 raw 统计。

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { analyzeQoe } = require('./qoe');

function pcapToTs(pcapFile, port) {
  return new Promise((resolve, reject) => {
    const script = path.join(__dirname, '..', 'scripts', 'pcap2ts.py');
    const proc = spawn('python3', [script, pcapFile, String(port)], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const chunks = [];
    let err = '';
    proc.stdout.on('data', (d) => chunks.push(d));
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(err.trim() || `pcap2ts exit ${code}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

async function analyzeRawPcap(pcapFile, refFile, port) {
  const ts = await pcapToTs(pcapFile, port);
  if (!ts.length) throw new Error('pcap has no UDP payload');

  const tsFile = pcapFile.replace(/\.pcap$/i, '.ts');
  fs.writeFileSync(tsFile, ts);

  const raw = await analyzeQoe(refFile, tsFile, { measureRaw: true });
  raw.rawTsFile = tsFile;
  return raw;
}

module.exports = { analyzeRawPcap };
