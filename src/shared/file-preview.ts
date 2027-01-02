/**
 * 文件查看器（T-FV / 原型 fv-mask 复刻）共享纯函数：扩展名分类 + CSV 表格预览解析。
 * 双侧共用（宿主判定读取形态 / 渲染层渲染分支），零依赖。
 * 读取纪律 = fs_read 同管线（宿主侧复用 fsReadTool：二进制拒读 / 256KB 截断 / redact 脱敏——K-FS-4）；
 * binary 类（pdf/xlsx 等）不读内容——仅 stat 元信息 + 系统打开（xlsx 不引入解析依赖：npm `xlsx`
 * 包历史 CVE，audit 门风险；csv 原生表格预览）；image 类（B-3）读字节 ≤8MB 回 dataUrl 内嵌渲染
 * （用户预览面非模型面——受管证据目录 carve-out 见宿主 filePreview）。
 */

export type FilePreviewKind = 'text' | 'csv' | 'html' | 'image' | 'binary'

/** 文本类扩展名（走 fs_read 管线读内容）——查看器口径（比附件 fulltext 面更宽，含 ini/toml/env 等） */
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonc', '.yml', '.yaml', '.xml', '.ini', '.cfg', '.conf', '.toml', '.log',
  '.env', '.env.example', '.gitignore', '.gitattributes', '.license',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.less',
  '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.sh', '.sql',
])

const CSV_EXTS = new Set(['.csv', '.tsv'])
const HTML_EXTS = new Set(['.html', '.htm'])
/**
 * B-3（D-VB3-3）：图片内嵌预览（栅格类——用户终端唯一仲裁的证据可视面；§4.8 截图证据
 * FileViewer 渲染）。SVG 不入列（XML 文本可内嵌脚本——预览面不执行脚本的既有口径保守外延）。
 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
/** 图片预览字节上限（fail-visible——大图走系统打开） */
export const IMAGE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}

export function imageMimeOf(name: string): string | null {
  return IMAGE_MIME[extOf(name)] ?? null
}

/**
 * 系统打开白名单（H-2 安全复核 2026-11-29 P0：黑名单 → 白名单翻转）。
 * 原黑名单仅 15 个扩展名，尾点/尾空格/未知可执行形态（.hta/.msix/.appinstaller/.url/.rdp/.msc
 * 等）全部漏放。现口径 = **deny-by-default**：仅文档/数据类可系统打开（预览分类 text/csv/html/
 * image 同域 + pdf/office 文档），其余扩展名一律拒绝——查看器仅供预览，内容照常可读。
 */
const OPENABLE_EXTS = new Set([
  ...TEXT_EXTS,
  ...CSV_EXTS,
  ...HTML_EXTS,
  ...IMAGE_EXTS,
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.rtf', '.odt', '.ods', '.odp',
])

/**
 * 路径形态拒绝面（H-2 复现清单——白名单外的第二道闸，与扩展名判定叠加）：
 *  - 尾部点/空格：Win32 路径规范化会剥离（`evil.exe.` 过黑名单 = 实锤绕过）；
 *  - UNC / 设备路径：`\\`、`//` 前缀（`\\?\`、`\\.\` 同族）——UNC 触发 SMB 认证外泄面；
 *  - 盘符内冒号（ADS 交换数据流）：`C:` 前缀剥离后 basename 残留 `:`（`x.md:stream`）；
 *    盘符相对形态（`C:x.md`）同拒；
 *  - 协议串：`ms-settings:privacy` 等非盘符 scheme——shell.openPath 的误用面。
 */
export function isDangerousPathShape(target: string): boolean {
  if (/[.\s]+$/u.test(target)) return true // 尾部点/空白（Win32 规范化剥离 = 后缀花招载体）
  if (/^(\\\\|\/\/)/u.test(target)) return true // UNC / 设备路径（\\?\ 与 \\.\\ 同被 \\ 前缀覆盖）
  const drive = /^[a-za-z]:(?![\\/])/iu.exec(target) // 盘符相对形态（C:x.md——冒号后无分隔符）
  if (drive) return true
  const afterDrive = /^[a-za-z]:[\\/]/iu.test(target) ? target.slice(2) : target
  // 盘符外残留冒号 = ADS 交换数据流或裸协议串（ms-settings: 等——单字母 scheme 已被盘符前缀收编）
  if (afterDrive.includes(':')) return true
  return false
}

export function extOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name
  const i = base.lastIndexOf('.')
  return i <= 0 ? '' : base.slice(i).toLowerCase()
}

/** how:'browser' 服务端复校验（H-2：浏览器打开仅 HTML——原 IPC 层零校验，任意路径走 openExternal） */
export function isOpenableInBrowser(name: string): boolean {
  const ext = extOf(name)
  return ext === '.html' || ext === '.htm'
}

export function classifyPreviewFile(name: string): FilePreviewKind {
  const ext = extOf(name)
  if (CSV_EXTS.has(ext)) return 'csv'
  if (HTML_EXTS.has(ext)) return 'html'
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (TEXT_EXTS.has(ext)) return 'text'
  return 'binary'
}

/**
 * 系统打开拒绝面（H-2 P0 双闸：白名单扩展名 + 路径形态；入参 = 完整目标路径或文件名）。
 * 黑名单时代已废——deny-by-default：白名单外扩展与危险形态（尾点/UNC/ADS/协议串）全部拒。
 */
export function isExecutableOpenBlocked(target: string): boolean {
  return isDangerousPathShape(target) || !OPENABLE_EXTS.has(extOf(target))
}

export function previewCsvDelimiter(name: string): string {
  return extOf(name) === '.tsv' ? '\t' : ','
}

/** 类型图标（原型 fv-ico 同款 emoji 面） */
export function previewIconOf(name: string): string {
  const ext = extOf(name)
  if (ext === '.md' || ext === '.markdown') return '📝'
  if (HTML_EXTS.has(ext)) return '🌐'
  if (CSV_EXTS.has(ext) || ext === '.xlsx' || ext === '.xls') return '📊'
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'].includes(ext)) return '🖼️'
  return '📄'
}

/** 元信息字节格式（3.8 KB / 284 KB / 1.9 MB——原型 meta 同款） */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 工作区相对路径 → 绝对路径（渲染层无 node:path——词法解析，Windows 盘符优先；
 * 与宿主 fsReadTool 的 path.isAbsolute 判定同口径）。
 */
export function resolveViewerPath(root: string, rawPath: string): string {
  if (/^[a-za-z]:[\\/]/i.test(rawPath) || rawPath.startsWith('\\\\') || rawPath.startsWith('/')) return rawPath
  const sep = root.includes('/') && !root.includes('\\') ? '/' : '\\'
  return root.replace(/[\\/]+$/, '') + sep + rawPath.replace(/^[\\/]+/, '')
}

export interface CsvPreview {
  rows: string[][]
  totalRows: number
  truncated: boolean
}

/**
 * RFC4180 近似解析（引号字段含逗号/换行/"" 转义；CRLF/CR/LF 均为一行界）——预览面 only，
 * 完整内容以系统程序打开为准（原型脚注口径）。返回前 maxRows 行 + 真实行数（禁伪造总数）。
 */
export function parseCsvPreview(text: string, maxRows = 20, delimiter = ','): CsvPreview {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let total = 0
  const pushField = (): void => {
    row.push(field)
    field = ''
  }
  const pushRow = (): void => {
    pushField()
    total++
    if (rows.length < maxRows) rows.push(row)
    row = []
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === delimiter) {
      pushField()
    } else if (c === '\n') {
      pushRow()
    } else if (c === '\r') {
      if (text[i + 1] === '\n') i++
      pushRow()
    } else {
      field += c
    }
  }
  if (field !== '' || row.length > 0) pushRow()
  return { rows, totalRows: total, truncated: total > rows.length }
}
