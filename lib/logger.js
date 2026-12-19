'use strict';

/**
 * 简单的日志与错误收集模块。
 * - 控制台彩色输出（无第三方依赖，使用 ANSI 转义）
 * - 收集处理过程中的错误，最终统一写入日志文件
 */

const fs = require('fs');
const path = require('path');

const COLORS = {
  reset: '\x1b[0m',
  gray: '\x1b[90m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
};

// 仅当输出到 TTY 时启用颜色，避免重定向到文件时出现乱码。
const useColor = process.stdout && process.stdout.isTTY;

function paint(color, text) {
  if (!useColor) return text;
  return `${COLORS[color] || ''}${text}${COLORS.reset}`;
}

class Logger {
  constructor(options = {}) {
    this.verbose = !!options.verbose;
    this.errors = []; // { file, stage, message }
    this.warnings = [];
  }

  info(msg) {
    console.log(msg);
  }

  step(msg) {
    console.log(paint('cyan', '▶ ') + msg);
  }

  success(msg) {
    console.log(paint('green', '✓ ') + msg);
  }

  debug(msg) {
    if (this.verbose) console.log(paint('gray', '  ' + msg));
  }

  warn(msg, meta) {
    this.warnings.push({ message: msg, meta });
    console.warn(paint('yellow', '⚠ ') + msg);
  }

  error(msg, meta) {
    this.errors.push({ message: msg, ...(meta || {}) });
    console.error(paint('red', '✗ ') + msg);
  }

  /**
   * 记录单个文件处理失败（不打断整体流程）。
   */
  fileError(file, stage, err) {
    const message = err && err.message ? err.message : String(err);
    this.errors.push({ file, stage, message });
    console.error(paint('red', '✗ ') + `[${stage}] ${file}: ${message}`);
  }

  hasErrors() {
    return this.errors.length > 0;
  }

  /**
   * 将错误与警告写入日志文件（若无错误则不生成）。
   */
  flushToFile(logPath) {
    if (this.errors.length === 0 && this.warnings.length === 0) return null;
    const lines = [];
    lines.push(`# 构建日志 ${new Date().toISOString()}`);
    lines.push('');
    if (this.errors.length) {
      lines.push(`## 错误 (${this.errors.length})`);
      for (const e of this.errors) {
        const loc = e.file ? `[${e.stage || '?'}] ${e.file}` : `[${e.stage || 'general'}]`;
        lines.push(`- ${loc}: ${e.message}`);
      }
      lines.push('');
    }
    if (this.warnings.length) {
      lines.push(`## 警告 (${this.warnings.length})`);
      for (const w of this.warnings) {
        lines.push(`- ${w.message}`);
      }
      lines.push('');
    }
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.writeFileSync(logPath, lines.join('\n'), 'utf8');
      return logPath;
    } catch (e) {
      console.error(paint('red', '✗ ') + `无法写入日志文件 ${logPath}: ${e.message}`);
      return null;
    }
  }
}

module.exports = { Logger, paint };
