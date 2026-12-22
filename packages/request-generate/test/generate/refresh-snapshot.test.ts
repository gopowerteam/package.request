import type { GenerateOptions } from '../../src/types/generate-options'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Generate } from '../../src/generate'
import v3Minimal from '../fixtures/v3-minimal.json'

/**
 * 在临时目录中执行异步用例(结束后恢复 cwd 并清理)
 */
async function withTempCwd(fn: (tmpDir: string) => Promise<void>) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-refresh-test-'))
  const cwd = process.cwd()
  process.chdir(tmpDir)

  try {
    await fn(tmpDir)
  }
  finally {
    process.chdir(cwd)
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function createOptions(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    gateway: 'https://gw.example.com',
    openapi: '/v3/api-docs',
    output: 'generated',
    exportModels: true,
    logger: false,
    ...overrides,
  }
}

/**
 * 准备本地快照(模拟旧 download 阶段写入 .request 的产物)
 */
function prepareLocalDocument(name: string, content: unknown) {
  fs.mkdirSync('.request', { recursive: true })
  fs.writeFileSync(path.join('.request', `${name}.json`), JSON.stringify(content))
}

/**
 * 构造 200 响应(带 ETag,供条件请求断言)
 */
function jsonResponder(doc: unknown, etag: string) {
  return vi.fn(async (_input: string | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify(doc), {
      status: 200,
      headers: { etag },
    })
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('generate.startup - 快照刷新', () => {
  it('uRL 内容变化时应刷新快照并基于新文档重新生成', async () => {
    await withTempCwd(async () => {
      prepareLocalDocument('app', v3Minimal)
      const options = createOptions({
        applications: { app: 'svc' },
      })
      await Generate.startup(options)

      // 接口升级:User 新增 email 字段
      const docV2 = structuredClone(v3Minimal)
      ;(docV2.components.schemas.User.properties as Record<string, unknown>).email
        = {
          type: ['string', 'null'],
        }
      vi.stubGlobal('fetch', jsonResponder(docV2, '"v2"'))

      await Generate.startup(options)

      // 快照已对齐最新文档,产物包含新字段
      const snapshot = JSON.parse(fs.readFileSync(path.join('.request', 'app.json'), 'utf-8'))
      expect(snapshot.components.schemas.User.properties.email).toBeDefined()
      const userModel = fs.readFileSync(path.join('generated', 'app', 'models', 'User.ts'), 'utf-8')
      expect(userModel).toContain('email')
    })
  })

  it('条件请求返回 304 时应保持快照并跳过重新生成', async () => {
    await withTempCwd(async () => {
      prepareLocalDocument('app', v3Minimal)

      const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const validator = (init?.headers as Record<string, string>)?.['If-None-Match']
        if (validator === '"v1"') {
          return new Response(null, { status: 304 })
        }
        return new Response(JSON.stringify(v3Minimal), {
          status: 200,
          headers: { etag: '"v1"' },
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      const options = createOptions({
        applications: { app: 'svc' },
      })
      await Generate.startup(options)

      // 二次运行:304 → 快照未变 → 账本命中 → 不重建产物
      const userTs = path.join('generated', 'app', 'models', 'User.ts')
      fs.rmSync(userTs)
      await Generate.startup(options)

      expect(fs.existsSync(userTs)).toBe(false)
      expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ 'If-None-Match': '"v1"' })
    })
  })

  it('刷新失败但快照存在时应告警并基于旧快照继续生成', async () => {
    await withTempCwd(async () => {
      prepareLocalDocument('app', v3Minimal)
      vi.stubGlobal('fetch', vi.fn(async () => {
        throw new TypeError('fetch failed(模拟网络不可达)')
      }))

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const options = createOptions({
        applications: { app: 'svc' },
        logger: true,
      })
      await Generate.startup(options)

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('接口快照刷新失败'))
      expect(fs.existsSync(path.join('generated', 'app', 'models', 'User.ts'))).toBe(true)
    })
  })

  it('刷新失败且快照缺失时应中断并给出明确指引', async () => {
    await withTempCwd(async () => {
      vi.stubGlobal('fetch', vi.fn(async () => {
        throw new TypeError('fetch failed(模拟网络不可达)')
      }))

      const options = createOptions({
        applications: { app: 'svc' },
      })
      await expect(Generate.startup(options)).rejects.toThrow(/快照刷新失败且本地快照不存在[\s\S]*request-download/)

      expect(fs.existsSync('generated')).toBe(false)
    })
  })

  it('本地文件输入时应直读同步快照,不走网络', async () => {
    await withTempCwd(async (tmpDir) => {
      const source = path.join(tmpDir, 'source.json')
      fs.writeFileSync(source, JSON.stringify(v3Minimal))

      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)

      const options = createOptions({ gateway: '', openapi: source })
      await Generate.startup(options)

      expect(fs.existsSync(path.join('generated', 'default', 'models', 'User.ts'))).toBe(true)
      expect(fetchSpy).not.toHaveBeenCalled()

      // 源文件升级 → 快照自动同步 → 重新生成包含新字段
      const docV2 = structuredClone(v3Minimal)
      ;(docV2.components.schemas.User.properties as Record<string, unknown>).email
        = {
          type: ['string', 'null'],
        }
      fs.writeFileSync(source, JSON.stringify(docV2))

      await Generate.startup(options)

      const userModel = fs.readFileSync(path.join('generated', 'default', 'models', 'User.ts'), 'utf-8')
      expect(userModel).toContain('email')
    })
  })

  it('logger:false 时刷新失败不应产生任何 console 输出', async () => {
    await withTempCwd(async () => {
      prepareLocalDocument('app', v3Minimal)
      vi.stubGlobal('fetch', vi.fn(async () => {
        throw new TypeError('fetch failed(模拟网络不可达)')
      }))

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const options = createOptions({
        applications: { app: 'svc' },
        logger: false,
      })
      await Generate.startup(options)

      expect(warnSpy).not.toHaveBeenCalled()
    })
  })
})
