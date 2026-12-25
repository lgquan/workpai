---
name: diagnose-windows-sandbox-acl
description: 在 Windows 工作区遇到异常权限拒绝时，经你批准后检查并尝试修复目录权限。
---

仅在 Windows 工作区内本应允许的操作被意外拒绝时，才用 `diagnose_windows_sandbox_acl` 提交实际失败的相对路径。每次须经用户批准才可检查和修复。只读、计划模式、工具不可用或用户拒绝时停止，不绕过限制。按结果说明改动、验证情况和恢复记录目录。
