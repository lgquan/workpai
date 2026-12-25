---
name: office
description: 创建和编辑 Word、PowerPoint、Excel 文件，预览排版并核对公式结果。
---

1. 保留原件，除非用户要求覆盖。按本轮权限在工作区处理文件。旧版 `.doc`、`.ppt`、`.xls` 先用 `office_convert` 转换。使用项目指定或应用提供的 Python，执行前检查依赖，缺少时说明。
2. Word 用 python-docx 在 run 内修改文字，避免整段赋值丢失样式。中文字体同时设置 `w:eastAsia`。
3. PowerPoint 用 python-pptx 编辑，用 `office_render` 预览改动页，检查文字溢出和重叠。
4. Excel 用 openpyxl 编辑，保留其他工作表、公式和格式。需要显示计算结果时用 `office_recalculate` 重算并核对。
5. 仅使用本轮可用的工具。按需用 `load_office_skill` 查看格式说明，用 `present` 交付成品，注明未能验证的部分。
