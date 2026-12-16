# GitHub 同步

完成本项目的代码修改并进行相应验证后，将本次任务的改动提交，并推送到 `origin` 对应的 GitHub 分支。默认同步到 `main`，用户指定其他分支时按其要求执行。

提交时只包含本次任务涉及的改动。推送遇到身份验证、远端更新或分支保护时，报告具体原因，避免强制推送。

# GitHub 发行

用户要求发行新版本时，先核对远端 main、最新正式版本和已有标签。同步 package.json、package-lock.json 与中英文更新日志，运行 `node scripts/publish.mjs --check`、类型检查和测试。按 README 的「自动发行」步骤推送本次提交和正式版本标签，由 GitHub Actions 的 Release 工作流完成构建、上传和发布。无需另建 publish-v 分支、预建草稿或从本地上传附件。

跟踪对应标签的运行结果。上传失败可重跑失败的作业，保留草稿。发布后核对 GitHub Release 状态、两个平台的压缩包、双语日志及 SHA256SUMS.txt。仅修改工作流时可手动运行 Release 演练，无需发行新版本。
