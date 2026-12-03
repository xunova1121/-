import { stockImageTool } from './stockImageTool.js';
import { pptIconCatalogTool } from './pptIconCatalogTool.js';
import { createDocumentGenerateTool } from './documentGenerateTool.js';
import { createLongDocumentTool } from './longDocumentTool.js';
import { createDocumentEditingTools } from './documentEditingTools.js';
import { createDocumentInspectionTools } from './documentInspectionTools.js';
import { documentStyleContext } from './memory.js';
import { withDocumentStyles } from './documentStyles.js';
import { throwControl } from '../core/networkRequest.js';
import { createProfessionalDocumentTools, DRAFT_FIRST, DIRECT_FILE } from './professionalDocumentTools.js';
import { mediaRequirement } from './actionDelivery.js';
import { formattingOnly } from './documentPreservation.js';
import { tableReplicaRequest } from './spreadsheetReplica.js';
import { simpleDocumentTask } from './documentToolProfile.js';

/**
 * 模型自己写好方案正文、直接用 create_document 打包成 Word，会绕开专业流程里的常规章节、文风规则和“先出草稿”
 * （2026-12-01 用户：10 页资产平台方案 78 秒出 Word，仍是“结论与建议…需要拍板的事项”和口语化写法）。
 * 方案、报告类 Word/PDF 且正文由模型新写的，改交专业流程；整理已有内容、只排版、套模板、定稿时不转。
 */
export function proposalBypass(name, args = {}, request = '') {
  if (name !== 'create_document') return false;
  const format = args.format || (/\.pdf$/i.test(args.path || '') ? 'pdf' : 'docx');
  if (!['docx', 'pdf'].includes(format)) return false;
  if (args.source_path || args.source_requirement_id || args.template_id || (args.template && args.template !== 'none')) return false;
  if (String(args.content || '').replace(/\s/g, '').length < 1500) return false;
  const text = String(request || '');
  if (simpleDocumentTask(text) || formattingOnly(text) || DIRECT_FILE.test(text)) return false;
  return DRAFT_FIRST.test(`${args.title || ''} ${args.path || ''} ${text}`);
}

/** 文档工具入口只组装，具体制作、修改、计划和验收各自独立。 */
export function createDocumentTools(ctx) {
  ctx = withDocumentStyles(ctx, documentStyleContext);
  const tools = [stockImageTool(ctx), pptIconCatalogTool, ...createProfessionalDocumentTools(ctx), ...createDocumentEditingTools(ctx), ...createDocumentInspectionTools(), createDocumentGenerateTool(ctx), createLongDocumentTool(ctx)];
  return tools.map((tool) => ({
    ...tool,
    run: async (...args) => {
      try {
        const request = String(args[1]?.rawRequestText || args[0]?.requirements || '');
        if (/^(write_long_document|write_professional_document)$/.test(tool.name) && args[0]?.format === 'xlsx' && tableReplicaRequest(request)) {
          throw Object.assign(new Error('照图还原Excel请用create_document绑定source_path原图、content空；不能用普通专业台账重排'), { code: 'TABLE_REPLICA_SOURCE', kind: 'input' });
        }
        if (/^(write_long_document|write_professional_document)$/.test(tool.name) && (args[0]?.format || 'docx') === 'docx' && formattingOnly(request)) {
          throw Object.assign(new Error('只排版任务请用create_document绑定用户原文；不进入长文重写或专业起草流程'), { code: 'DOCUMENT_SOURCE', kind: 'validation' });
        }
        const isPpt = args[0]?.format === 'pptx' || /\.pptx$/i.test(args[0]?.path || '');
        if (/^(create_document|write_long_document|write_professional_document)$/.test(tool.name) && isPpt && mediaRequirement(request)?.tool === 'create_diagram' && !/\d+\s*页|汇报|演示文稿|建设方案/.test(request)) throw Object.assign(new Error('独立架构图须用create_diagram或export_diagram从同一设计稿导出PPT，不能在普通PPT工具另画一版'), { code: 'USE_CANONICAL_DIAGRAM', kind: 'input' });
        if (proposalBypass(tool.name, args[0], request)) {
          const professional = tools.find((item) => item.name === 'write_professional_document');
          const task = [args[0].requirements, args[1]?.rawRequestText, args[0].title && `文档标题：${args[0].title}`].filter(Boolean).join('\n');
          const out = await professional.run({ task, format: args[0].format || 'docx', path: args[0].path, title: args[0].title }, args[1]);
          return `方案、报告类文档按专业流程写（常规章节、先出草稿），模型自拟的正文没有直接打包成 Word。\n${out}`;
        }
        return await tool.run(...args);
      } catch (error) {
        throwControl(error, args[1]?.signal);
        if (!error.code && !error.status && !error.kind) {
          error.code = 'DOCUMENT_OPERATION';
          error.kind = 'document';
        }
        throw error;
      }
    }
  }));
}
