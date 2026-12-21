/**
 * AO-029（Issue #64）: コマンドライン引数の値の文法。次の表は、AO-027 の初期（独立レビュー R1-H4・R2-M1・R3・R4・R5 の指摘と、AO-027 の初期の CLI の入力）の入力に対する、**AO-029 の実装後の出力**（`redactText` と返却境界）。
 * 入力が単一の物理行で、既存の完全な伏せ字を含まないとき（AO-004 §4.7 の R9）は、AO-029 が値の文法を読んで伏せる。物理改行を含む入力は、AO-029 を適用しないので、base main（`0478823`）・AO-027 と同じ出力のまま。
 * **これらは漏れを「正しい」とするものではない。** 値の断片が残る入力（K の一覧に載る既知の取りこぼし）は、出力に残る断片そのものを固定している。
 * 入力はすべて匿名の合成値。出力は、AO-029 の実装後の出力を一度だけ生成して貼り付けたもの（AO-027 までの出力は、git の履歴にある）。
 */
export const CLI_DEFERRED_MAIN_OUTPUTS: Readonly<Record<string, { unit: string; boundary: string }>> = {
  "--password abc\\ CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "--password abc\\\\ CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "--password abc\\\\\\ CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "--password abc\\\tCANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "--password one\\\ntwoCANARYZQ": {
    "unit": "--password [REDACTED]\ntwoCANARYZQ",
    "boundary": "--password [REDACTED]\ntwoCANARYZQ"
  },
  "--password one\\\r\ntwoCANARYZQ": {
    "unit": "--password [REDACTED]\r\ntwoCANARYZQ",
    "boundary": "--password [REDACTED]\r\ntwoCANARYZQ"
  },
  "--api_key CANARYZQ": {
    "unit": "--api_key [REDACTED]",
    "boundary": "--api_key [REDACTED]"
  },
  "--access.token CANARYZQ": {
    "unit": "--access.token [REDACTED]",
    "boundary": "--access.token [REDACTED]"
  },
  "--password -CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "--password --CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "\"--password CANARYZQ": {
    "unit": "\"--password [REDACTED]",
    "boundary": "\"--password [REDACTED]"
  },
  "'--token CANARYZQ": {
    "unit": "'--token [REDACTED]",
    "boundary": "'--token [REDACTED]"
  },
  "run\\n--password CANARYZQ": {
    "unit": "run\\n--password [REDACTED]",
    "boundary": "run\\n--password [REDACTED]"
  },
  "--password\fCANARYZQ": {
    "unit": "--password\f[REDACTED]",
    "boundary": "--password\f[REDACTED]"
  },
  "--password abc　CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "--password CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "--password CANARYZQ": {
    "unit": "--password [REDACTED]",
    "boundary": "--password [REDACTED]"
  },
  "-Password\t\"Proxy-Authorization:\"\"\" \"\ndZQ\"": {
    "unit": "-Password\t[REDACTED]\ndZQ\"",
    "boundary": "-Password\t[REDACTED]\ndZQ\""
  },
  "--password=abc,\"one CANARYZQ\"": {
    "unit": "--password=[REDACTED]",
    "boundary": "[REDACTED]"
  },
  "--password=abc,one\\ CANARYZQ": {
    "unit": "--password=[REDACTED]",
    "boundary": "[REDACTED]"
  },
  "--api_key=a;b\\ CANARYZQ": {
    "unit": "--api_key=[REDACTED]",
    "boundary": "[REDACTED]"
  },
  "-token=a&b\"c CANARYZQ\"": {
    "unit": "-token=[REDACTED]",
    "boundary": "[REDACTED]"
  },
  "--secret=a}b\\ CANARYZQ": {
    "unit": "--secret=[REDACTED]",
    "boundary": "[REDACTED]"
  },
  "-Password\t'Bearer \"'\n\"\"'\ndZQ\"": {
    "unit": "-Password\t[REDACTED]",
    "boundary": "-Password\t'[REDACTED]'\ndZQ\""
  },
  "run \"--password=abc,\\\"one CANARYZQ\\\"\"": {
    "unit": "run \"--password=[REDACTED]\"",
    "boundary": "run \"[REDACTED]\""
  },
  "\"run\\u0020--password CANARYZQ\"": {
    "unit": "\"run\\u0020--password [REDACTED]",
    "boundary": "\"run\\u0020--password [REDACTED]"
  },
  "\"run\\u0009--password CANARYZQ\"": {
    "unit": "\"run\\u0009--password [REDACTED]",
    "boundary": "\"run\\u0009--password [REDACTED]"
  },
  "\"run\\u000a--password CANARYZQ\"": {
    "unit": "\"run\\u000a--password [REDACTED]",
    "boundary": "\"run\\u000a--password [REDACTED]"
  },
  "\"run\\u000D--password CANARYZQ\"": {
    "unit": "\"run\\u000D--password [REDACTED]",
    "boundary": "\"run\\u000D--password [REDACTED]"
  },
  "\"run\\u0020--password=abc,\\\"one CANARYZQ\\\"\"": {
    "unit": "\"run\\u0020--password=[REDACTED]\"",
    "boundary": "\"[REDACTED]\""
  },
  "run.--password=abc,\"one CANARYZQ\"": {
    "unit": "run.--password=[REDACTED]",
    "boundary": "[REDACTED]"
  },
  "cmd \"--password=abc\"'one CANARYZQ'": {
    "unit": "cmd \"--password=[REDACTED]",
    "boundary": "cmd [REDACTED]"
  },
  "cmd \"--password=abc\"\"x y CANARYZQ\"": {
    "unit": "cmd \"--password=[REDACTED]",
    "boundary": "cmd \"[REDACTED]\""
  },
  "{\"cmd\":\"--password abc\\\" CANARYZQ\"}": {
    "unit": "{\"cmd\":\"--password [REDACTED] CANARYZQ\"}",
    "boundary": "{\"cmd\":\"--password [REDACTED] CANARYZQ\"}"
  },
  "cmd --password abc\\\"def\"one CANARYZQ\"": {
    "unit": "cmd --password [REDACTED]",
    "boundary": "cmd --password [REDACTED]"
  },
  "cmd --password=abc\\\"def\"one CANARYZQ\"": {
    "unit": "cmd --password=[REDACTED]",
    "boundary": "cmd [REDACTED]"
  },
  "run.-password=abc,\"one CANARYZQ\"": {
    "unit": "run.-password=[REDACTED]",
    "boundary": "[REDACTED]"
  },
  "\"run\\U0020--password CANARYZQ\"": {
    "unit": "\"run\\U0020--password [REDACTED]",
    "boundary": "\"run\\U0020--password [REDACTED]"
  },
  "\"run\\U0020--password=abc,\\\"one CANARYZQ\\\"\"": {
    "unit": "\"run\\U0020--password=[REDACTED]\"",
    "boundary": "\"[REDACTED]\""
  },
  "run.-password CANARYZQ": {
    "unit": "run.-password [REDACTED]",
    "boundary": "run.-password [REDACTED]"
  },
  "x-token=--password abc\"def CANARYbZQ\"COOKIE:\\\"\"Cookie:Q\"\\\"\r\nCANARYcZQ\"\"": {
    "unit": "x-token=[REDACTED] abc\"def CANARYbZQ\"COOKIE:[REDACTED]",
    "boundary": "[REDACTED] abc\"def [REDACTED]"
  },
  "KEEP before\ncmd \"--password=abc\"'one x'": {
    "unit": "KEEP before\ncmd \"--password=[REDACTED]\"'one x'",
    "boundary": "KEEP before\ncmd [REDACTED] x'"
  },
  "--password abc\\ CANARYZQ done": {
    "unit": "--password [REDACTED] done",
    "boundary": "--password [REDACTED] done"
  },
  "--password one\\\ntwoCANARYZQ done": {
    "unit": "--password [REDACTED]\ntwoCANARYZQ done",
    "boundary": "--password [REDACTED]\ntwoCANARYZQ done"
  },
  "--password abc　CANARYZQ end": {
    "unit": "--password [REDACTED] end",
    "boundary": "--password [REDACTED] end"
  },
  "--password=abc,\"one CANARYZQ\" next": {
    "unit": "--password=[REDACTED] next",
    "boundary": "[REDACTED] next"
  }
};

export const CLI_DEFERRED_INPUTS: readonly string[] = [
  "--password abc\\ CANARYZQ",
  "--password abc\\\\ CANARYZQ",
  "--password abc\\\\\\ CANARYZQ",
  "--password abc\\\tCANARYZQ",
  "--password one\\\ntwoCANARYZQ",
  "--password one\\\r\ntwoCANARYZQ",
  "--api_key CANARYZQ",
  "--access.token CANARYZQ",
  "--password -CANARYZQ",
  "--password --CANARYZQ",
  "\"--password CANARYZQ",
  "'--token CANARYZQ",
  "run\\n--password CANARYZQ",
  "--password\fCANARYZQ",
  "--password abc　CANARYZQ",
  "--password CANARYZQ",
  "--password CANARYZQ",
  "-Password\t\"Proxy-Authorization:\"\"\" \"\ndZQ\"",
  "--password=abc,\"one CANARYZQ\"",
  "--password=abc,one\\ CANARYZQ",
  "--api_key=a;b\\ CANARYZQ",
  "-token=a&b\"c CANARYZQ\"",
  "--secret=a}b\\ CANARYZQ",
  "-Password\t'Bearer \"'\n\"\"'\ndZQ\"",
  "run \"--password=abc,\\\"one CANARYZQ\\\"\"",
  "\"run\\u0020--password CANARYZQ\"",
  "\"run\\u0009--password CANARYZQ\"",
  "\"run\\u000a--password CANARYZQ\"",
  "\"run\\u000D--password CANARYZQ\"",
  "\"run\\u0020--password=abc,\\\"one CANARYZQ\\\"\"",
  "run.--password=abc,\"one CANARYZQ\"",
  "cmd \"--password=abc\"'one CANARYZQ'",
  "cmd \"--password=abc\"\"x y CANARYZQ\"",
  "{\"cmd\":\"--password abc\\\" CANARYZQ\"}",
  "cmd --password abc\\\"def\"one CANARYZQ\"",
  "cmd --password=abc\\\"def\"one CANARYZQ\"",
  "run.-password=abc,\"one CANARYZQ\"",
  "\"run\\U0020--password CANARYZQ\"",
  "\"run\\U0020--password=abc,\\\"one CANARYZQ\\\"\"",
  "run.-password CANARYZQ",
  "x-token=--password abc\"def CANARYbZQ\"COOKIE:\\\"\"Cookie:Q\"\\\"\r\nCANARYcZQ\"\"",
  "KEEP before\ncmd \"--password=abc\"'one x'",
  "--password abc\\ CANARYZQ done",
  "--password one\\\ntwoCANARYZQ done",
  "--password abc　CANARYZQ end",
  "--password=abc,\"one CANARYZQ\" next"
];
