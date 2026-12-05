// Strata 两版共用一个引擎类型 'strata'：调度只认 kind，这里按部署 / 句柄分给老版（E:\Strata，start-strata.bat）或新版（发行版，strata launch）。
//   按部署：model.strata 带 family / model（isStrata2）的是新版；按句柄：start() 回的句柄带 v2:true 的是新版。
//   在跑的：两版各认各的（新版只看命令行在 %LOCALAPPDATA%\Strata 下的进程，老版跳过它们）。

import * as v1 from './strata.mjs';
import * as v2 from './strata2.mjs';
import { isStrata2 } from '../registry.mjs';

const pick = (model) => (isStrata2(model?.strata) ? v2 : v1);

export const missingFiles = (model, engine, o) => pick(model).missingFiles(model, engine, o);
export const start = (model, engine, o) => pick(model).start(model, engine, o);
export function ready(port, o = {}) { return (o.handle?.v2 || isStrata2(o.model?.strata) ? v2 : v1).ready(port, o); }
export function isAlive(handle) { return (handle?.v2 ? v2 : v1).isAlive(handle); }
export function stop(handle, o = {}) { return (handle?.v2 || isStrata2(o.model?.strata) ? v2 : v1).stop(handle, o); }
/** 在跑的：engine 是哪一版的引擎记录就问哪一版。 */
export function running(models, engine) { return (engine?.channel === 'release' ? v2 : v1).running(models, engine); }
export const fileList = (model, engine, o) => pick(model).fileList(model, engine, o);
// 老版的几个工具函数（迁移、页面）照旧可用
export const { resolveIn, requiredFiles, envOf, configOf, roleOf } = v1;
