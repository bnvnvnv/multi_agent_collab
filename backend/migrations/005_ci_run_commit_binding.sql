-- 005: CI 执行的代码绑定（09_CI_INTEGRATION §7）
-- Runner 回报必须声明所执行的 commit sha，服务端校验其属于该 ChangeSet 声明的 commit 集合。
-- git sha 内容寻址：按 sha checkout 的代码内容不可伪造，这把"跑的是不是这份代码"钉死。
ALTER TABLE ci_runs ADD COLUMN commit_sha TEXT;
