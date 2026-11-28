"use strict";
// 评估端二进制解析：优先环境变量，其次本机静态 libvmaf 构建，最后 PATH。
// 这样媒体/网络可以跑在容器里，而画质评估固定在宿主机的一套已知版本上。

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

function firstExisting(candidates) {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch (e) {}
  }
  return null;
}

const DEFAULT_FFMPEG_CANDIDATES = [
  process.env.FFMPEG_BIN,
  path.join(os.homedir(), "opt", "ffmpeg-vmaf", "bin", "ffmpeg"),
  "/home/lino/opt/ffmpeg-vmaf/bin/ffmpeg",
  "/opt/ffmpeg-vmaf/bin/ffmpeg",
].filter(Boolean);

const DEFAULT_FFPROBE_CANDIDATES = [
  process.env.FFPROBE_BIN,
  path.join(os.homedir(), "opt", "ffmpeg-vmaf", "bin", "ffprobe"),
  "/home/lino/opt/ffmpeg-vmaf/bin/ffprobe",
  "/opt/ffmpeg-vmaf/bin/ffprobe",
].filter(Boolean);

const FFMPEG_BIN = firstExisting(DEFAULT_FFMPEG_CANDIDATES) || "ffmpeg";
const FFPROBE_BIN = firstExisting(DEFAULT_FFPROBE_CANDIDATES) || "ffprobe";

function run(bin, args, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    let stderr = "";
    proc.stdout.on("data", (d) => stdout.push(d));
    proc.stderr.on("data", (d) => { stderr += d; });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0 && !opts.allowFailure) {
        const detail = stderr.trim().slice(-2000);
        reject(new Error(`${bin} exit ${code}${detail ? `: ${detail}` : ""}`));
        return;
      }
      resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr });
    });
  });
}

module.exports = { FFMPEG_BIN, FFPROBE_BIN, run, firstExisting };
