import type { OpenAPIV2, OpenAPIV3 } from 'openapi-types'
import type { GenerateClient } from '../types/generate-client'
import type {
  GenerateApplicationOptions,
  GenerateOptions,
} from '../types/generate-options'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { OpenAPIVersion } from '../config/enum.config'
import { Download } from '../download'
import { parseV2 } from '../parse/v2'
import { parseV3 } from '../parse/v3'
import { clearResults, collectResult, outputSummary, printPhaseBanner, startSpinner, stopSpinner } from '../progress'
import { registerHandlebarTemplates } from '../template'
import { checkRequestVersion } from '../utils/check-request-version'
import { getOpenApiDocument } from '../utils/get-openapi-document'
import { getOpenAPIVersion } from '../utils/get-openapi-version'
import { generateServiceOptions } from '../utils/get-services-options'
import { commitGenerationConfig, planGeneration } from './write-config'
import { writeModels } from './write-models'
import { writeServices } from './write-services'

type UnknownVersionDocument = OpenAPIV3.Document & OpenAPIV2.Document

/**
 * 刷新单个应用的接口快照(.request/<name>.json)
 *
 * generate 的产物完全来自本地快照;快照停留在旧接口时,生成会静默产出过期模型
 * (新字段/新模型缺失,表现为字段类型无法识别)。故生成前先对齐快照:
 * - URL 输入:条件请求(ETag/Last-Modified),内容未变化时 304 零写入
 * - 本地文件输入:直读复制
 * 失败降级:本地快照存在 → 告警后基于旧快照继续(离线可用);快照缺失 → 中断并给出明确指引
 */
async function refreshSnapshot(option: GenerateApplicationOptions, enabled: boolean): Promise<void> {
  const name = option.name ?? 'default'
  try {
    await Download.downloadOpenAPIFile(option)
  }
  catch (error) {
    const snapshotPath = path.resolve(option.baseDir ?? process.cwd(), '.request', `${name}.json`)
    const reason = error instanceof Error
      ? error.message
      : String(error)

    if (!fs.existsSync(snapshotPath)) {
      throw new Error(
        `接口快照刷新失败且本地快照不存在(${snapshotPath}):${reason};请检查网络或先运行 request-download`,
        { cause: error },
      )
    }

    if (enabled) {
      console.warn(`[request-generate] 接口快照刷新失败,本次生成基于本地快照 ${snapshotPath}:${reason}`)
    }
  }
}

export class Generate {
  public static options: GenerateOptions

  /**
   * 生成入口
   * @param options
   * @returns Promise<void>
   */
  static async startup(options: GenerateOptions) {
    clearResults()
    // 保存配置
    Generate.options = options
    const enabled = options.logger !== false

    // 校验宿主 @gopowerteam/request 版本是否满足生成产物要求(logger 关闭时静默)
    if (enabled) {
      checkRequestVersion(options.baseDir)
    }

    if (enabled) {
      printPhaseBanner('开始生成接口代码：')
      startSpinner('生成中...')
    }
    // 注册Handlebars模板
    registerHandlebarTemplates()
    // 刷新接口快照(先于账本判定:快照内容变化自然触发重新生成)
    const applicationOptions = generateServiceOptions(options)
    const refreshSettled = await Promise.allSettled(
      applicationOptions.map(option => refreshSnapshot(option, enabled)),
    )
    const refreshFailure = refreshSettled.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    if (refreshFailure) {
      throw refreshFailure.reason
    }
    // 生成服务列表并按账本规划增量(仅规划,账本在全部生成成功后提交)
    const { entries, pending } = planGeneration(applicationOptions, options)

    const applications: { client: GenerateClient, options: GenerateApplicationOptions }[] = []

    for (const applicationOption of pending) {
      const client = await Generate.generateApplicationClient(applicationOption)
      applications.push({
        client,
        options: applicationOption,
      })
    }

    for (const application of applications) {
      collectResult(
        application.options.name || 'default',
        application.client.models.length,
        application.client.services.length,
      )
      Generate.writeClient(application.client, application.options)
    }

    // 解析与写入全部成功后才提交账本;中途失败保持旧账本,下次运行重新生成
    commitGenerationConfig(entries, options.baseDir)

    if (enabled) {
      stopSpinner()
      outputSummary()
    }
  }

  static async getApiDocument(input: string): Promise<UnknownVersionDocument> {
    try {
      // 获取OPENAPI
      const document = await getOpenApiDocument(
        input,
      )

      return document as UnknownVersionDocument
    }
    catch (error) {
      throw new Error(`请求文件[${input}]失败,请稍后重试.`, { cause: error })
    }
  }

  /**
   * 生成应用
   */
  static async generateApplicationClient(options: GenerateApplicationOptions) {
    // 获取文档
    const document = await Generate.getApiDocument(options.input)
    // 获取版本号
    const version = getOpenAPIVersion(document)
    // 获取转换信息
    const client = Generate.generateClient(document, version)

    return client
  }

  /**
   * 生成对象信息
   * @param document
   * @param version
   * @returns GenerateClient
   */
  static generateClient(
    document: UnknownVersionDocument,
    version: OpenAPIVersion,
  ): GenerateClient {
    switch (version) {
      case OpenAPIVersion.V2:
        return parseV2(document)
      case OpenAPIVersion.V3:
        return parseV3(document)
      default:
        throw new Error(`不支持的OpenAPI版本: ${String(version)}`)
    }
  }

  /**
   * 写入Client对象
   * @param client
   * @param options
   */
  static writeClient(
    client: GenerateClient,
    options: GenerateApplicationOptions,
  ) {
    // 写入model
    writeModels(client, options)
    // 写入Service
    writeServices(client, options)
  }
}
