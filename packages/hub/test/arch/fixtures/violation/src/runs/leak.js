// 违规示例：runs 是执行事实层，不应反向依赖 tools
import { tool } from '../tools/tool.js'

export const broken = tool
