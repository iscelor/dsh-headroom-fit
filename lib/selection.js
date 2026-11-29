/**
 * 勾选状态存储：哪些路由要处理。
 *
 * 存在 `<profile>/dsh-headroom-fit.selection.json`，形如：
 *   { "strata/local": true, "workbuddy/hy4std": false }
 * 文件缺失时用默认值（本地勾、云端不勾）。用户改过一律以文件为准。
 *
 * @module dsh-headroom-fit/selection
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 选择文件名。 */
export const SELECTION_FILE = 'dsh-headroom-fit.selection.json'

/**
 * 候选目录：profile 优先，其次 cwd。
 * @returns {string[]}
 */
export function selectionDirs() {
  const dirs = []
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir !== '') dirs.push(profileDir)
  dirs.push(process.cwd())
  return dirs
}

/**
 * 读选择表。任何解析失败都退回空对象，不让坏文件阻断插件。
 * @returns {{ map: Record<string,boolean>, path: string|null }}
 */
export function loadSelection() {
  for (const dir of selectionDirs()) {
    const path = join(dir, SELECTION_FILE)
    try {
      const text = readFileSync(path, 'utf8')
      const parsed = JSON.parse(text)
      const map = {}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof key === 'string' && typeof value === 'boolean') map[key] = value
        }
      }
      return { map, path }
    } catch {
      // 文件不存在或损坏：继续看下一个目录
    }
  }
  return { map: {}, path: null }
}

/**
 * 写选择表。先写临时文件再 rename，避免半写。
 * @param {Record<string,boolean>} map 选择表
 * @returns {string|null} 实际写入路径
 */
export function saveSelection(map) {
  const body = JSON.stringify(map, null, 2)
  for (const dir of selectionDirs()) {
    const path = join(dir, SELECTION_FILE)
    const tmp = `${path}.tmp`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, path)
      return path
    } catch {
      // 试下一个目录
    }
  }
  return null
}

/**
 * 路由键：provider/model。
 * @param {string} provider provider id
 * @param {string} model 模型 id
 * @returns {string}
 */
export function routeKey(provider, model) {
  return `${provider}/${model}`
}
