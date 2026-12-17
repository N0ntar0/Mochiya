# P0-05 Workflow PoC（T3 Code v0.1.16）

稼働中の T3（`~/.t3`、ポート 3774）には触れず、使い捨ての T3 home で動かす。

```bash
T3=$(ls -d ~/.t3/wsl-runtime/sha256-*/t3)       # または PATH 上の t3
H=/tmp/mochiya-p0-wf-home
mkdir -p $H/userdata $H/workflows
echo '{"workflowsEnabled": true}' > $H/userdata/settings.json
cp poc/workflow-poc/*.ts $H/workflows/

# 親が T3 のスレッドで動いている場合、T3CODE_* を引き継がない
env -u T3CODE_THREAD_ID -u T3CODE_DESKTOP_HOST_SCOPE -u T3CODE_HOME -u T3CODE_WORKFLOWS \
  MOCHIYA_CONTROLLER_CLI=$PWD/poc/quota-and-budget/controller-cli.ts MOCHIYA_NODE=$(command -v node) \
  timeout 900 "$T3" serve --base-dir $H --host 127.0.0.1 --port 13774 --no-browser $H &

# ポートが開くだけでは足りない。userdata/server-runtime.json が書かれるまで CLI は
# "No running T3 Code server uses ..."（終了コード 1）を返す
until "$T3" workflow list --base-dir $H >/dev/null 2>&1; do sleep 0.5; done

w() { "$T3" workflow "$@" --base-dir $H; }
w start p0-poc --key poc-run-1 --input '{"mode":"approve"}' --json
w start p0-poc --key poc-run-1 --input '{"mode":"approve"}' --json   # 同じ runId が返る
w questions --json
w signal '{"choice":"approve"}' --run <runId> --wait approve-step
w show <runId> --json                                                 # completed
w start p0-poc --key poc-run-2 --input '{"mode":"approve"}' --json
w cancel <runId> --reason "p0-test" --json                            # cancelled

# 後片付け（必須）
kill "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).pid)' $H/userdata/server-runtime.json)"
rm -rf $H
```

- `p0-poc.ts`: コード step（外部 Controller CLI）→ `within("mochiya-pool", {limit: 2})` で並列判定 → `store` に記録 → Controller が拒否したら `stop` → `ask` で承認 → 模擬起動 step → 完了。`agent` step は使わないので、プロバイダーの使用枠は消費しない。
- `p0-extra.ts`: `p0-fail`（失敗した step で run が paused になる）と `p0-pool`（pool の上限と待ち行列、再起動後の継続）。
