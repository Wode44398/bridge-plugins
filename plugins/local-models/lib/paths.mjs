// 数据目录里各个文件的位置（契约第 4 节）。数据目录 = ctx.dataDir（<数据根>/plugin-data/local-models/）。
//   models.json      模型登记表 { v:1, models:[ModelRecord] }
//   engines.json     引擎登记表 { v:1, engines:[EngineRecord], current }
//   state.json       运行状态：路由端口、路由 Key、进程台账、每个模型上次加载用时
//   requests.jsonl   请求记录（满 2 MB 轮转成 requests.1.jsonl）
//   downloads.json   下载队列（C2 读写）
//   templates/       覆盖用的聊天模板 <模型 id>.jinja（C2 写，llama.cpp 起的时候用 --chat-template-file）
//   bin/             插件自己装的 llama.cpp（C2）
//   logs/            engine-<模型 id>.log：引擎自己的输出

import path from 'node:path';
import { mkdirSync } from 'node:fs';

export function dataPaths(dataDir) {
  const root = path.resolve(dataDir);
  return {
    root,
    models: path.join(root, 'models.json'),
    engines: path.join(root, 'engines.json'),
    state: path.join(root, 'state.json'),
    requests: path.join(root, 'requests.jsonl'),
    requestsOld: path.join(root, 'requests.1.jsonl'),
    downloads: path.join(root, 'downloads.json'),
    templates: path.join(root, 'templates'),
    bin: path.join(root, 'bin'),
    logs: path.join(root, 'logs'),
    engineLog: (modelId) => path.join(root, 'logs', `engine-${String(modelId).replace(/[^a-z0-9._-]/gi, '_')}.log`),
    template: (file) => path.join(root, 'templates', path.basename(String(file))),
  };
}

/** 建好数据目录与几个子目录（已在就不管）。 */
export function ensureDirs(p) {
  for (const d of [p.root, p.templates, p.logs]) {
    try { mkdirSync(d, { recursive: true }); } catch {}
  }
}
