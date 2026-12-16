/**
 * 全量数据备份工具
 *
 * 论坛类型切换等破坏性配置变更前调用：把 MongoDB 中所有集合导出为 JSON，
 * 同时复制 data/config.json，写入 manifest.json（时间、操作者、各集合文档数）。
 *
 * 备份目录默认：~/school-forum-backups/<label>-<timestamp>/
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const BACKUP_ROOT = path.join(os.homedir(), 'school-forum-backups');

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * @param {object} opts
 * @param {string} opts.label 备份目录前缀
 * @param {object} opts.meta  写入 manifest 的元信息
 * @returns {Promise<{dir:string, manifest:object}>}
 */
async function backupAllData({ label = 'backup', meta = {} } = {}) {
  const { mongoose } = require('../models');
  const conn = mongoose.connection;
  if (!conn || !conn.db) {
    throw new Error('数据库未连接，无法备份');
  }

  const dirName = `${label}-${stamp()}`;
  const dir = path.join(BACKUP_ROOT, dirName);
  fs.mkdirSync(dir, { recursive: true });

  const manifest = {
    createdAt: new Date().toISOString(),
    label,
    ...meta,
    collections: {}
  };

  const collections = await conn.db.listCollections().toArray();
  for (const info of collections) {
    const name = info.name;
    // 跳过系统集合
    if (name.startsWith('system.')) continue;
    const docs = await conn.db.collection(name).find({}).toArray();
    const safeName = name.replace(/[^A-Za-z0-9_-]/g, '_');
    fs.writeFileSync(path.join(dir, `${safeName}.json`), JSON.stringify(docs));
    manifest.collections[name] = docs.length;
  }

  // 附带配置文件（含论坛类型/安全策略等）
  try {
    const cfgPath = path.join(__dirname, '../../data/config.json');
    if (fs.existsSync(cfgPath)) {
      fs.copyFileSync(cfgPath, path.join(dir, 'config.json'));
      manifest.configIncluded = true;
    }
  } catch (e) {
    manifest.configError = e.message;
  }

  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { dir, manifest };
}

module.exports = { BACKUP_ROOT, backupAllData };
