/**
 * AO-027（Issue #61）: コマンドライン引数の値の文法は AO-029（Issue #64）で扱う。この PR では、コマンドライン引数の読みは base main（`0478823`）と同じ。
 * 次の表は、#64 で扱う入力（独立レビュー R1-H4・R2-M1・R3・R4・R5 の指摘と、AO-027 の初期の CLI の入力）に対する、base main の出力（`redactText` と返却境界）。
 * **これらは漏れを「正しい」とするものではなく、既知の取りこぼしを現状（base main と同じ）に固定する。** #64 で読みを直すときは、この表を正しい期待値に置き換える。
 * 入力はすべて匿名の合成値。出力は base main の出力を一度だけ生成して貼り付けたもの。
 */
export const CLI_DEFERRED_MAIN_OUTPUTS: Readonly<Record<string, { unit: string; boundary: string }>> = {
  "--password abc\\ CANARYZQ": {
    "unit": "--password [REDACTED] CANARYZQ",
    "boundary": "--password [REDACTED] CANARYZQ"
  },
  "--password abc\\\\ CANARYZQ": {
    "unit": "--password [REDACTED] CANARYZQ",
    "boundary": "--password [REDACTED] CANARYZQ"
  },
  "--password abc\\\\\\ CANARYZQ": {
    "unit": "--password [REDACTED] CANARYZQ",
    "boundary": "--password [REDACTED] CANARYZQ"
  },
  "--password abc\\\tCANARYZQ": {
    "unit": "--password [REDACTED]\tCANARYZQ",
    "boundary": "--password [REDACTED]\tCANARYZQ"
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
    "unit": "--api_key CANARYZQ",
    "boundary": "--api_key CANARYZQ"
  },
  "--access.token CANARYZQ": {
    "unit": "--access.token CANARYZQ",
    "boundary": "--access.token CANARYZQ"
  },
  "--password -CANARYZQ": {
    "unit": "--password -CANARYZQ",
    "boundary": "--password -CANARYZQ"
  },
  "--password --CANARYZQ": {
    "unit": "--password --CANARYZQ",
    "boundary": "--password --CANARYZQ"
  },
  "\"--password CANARYZQ": {
    "unit": "\"--password CANARYZQ",
    "boundary": "\"--password CANARYZQ"
  },
  "'--token CANARYZQ": {
    "unit": "'--token CANARYZQ",
    "boundary": "'--token CANARYZQ"
  },
  "run\\n--password CANARYZQ": {
    "unit": "run\\n--password CANARYZQ",
    "boundary": "run\\n--password CANARYZQ"
  },
  "--password\fCANARYZQ": {
    "unit": "--password\fCANARYZQ",
    "boundary": "--password\fCANARYZQ"
  },
  "--password abc　CANARYZQ": {
    "unit": "--password [REDACTED]　CANARYZQ",
    "boundary": "--password [REDACTED]　CANARYZQ"
  },
  "--password CANARYZQ": {
    "unit": "--password CANARYZQ",
    "boundary": "--password CANARYZQ"
  },
  "--password CANARYZQ": {
    "unit": "--password CANARYZQ",
    "boundary": "--password CANARYZQ"
  },
  "-Password\t\"Proxy-Authorization:\"\"\" \"\ndZQ\"": {
    "unit": "-Password\t[REDACTED]\ndZQ\"",
    "boundary": "-Password\t[REDACTED]\ndZQ\""
  },
  "--password=abc,\"one CANARYZQ\"": {
    "unit": "--password=[REDACTED],\"one CANARYZQ\"",
    "boundary": "[REDACTED] CANARYZQ\""
  },
  "--password=abc,one\\ CANARYZQ": {
    "unit": "--password=[REDACTED],one\\ CANARYZQ",
    "boundary": "[REDACTED] CANARYZQ"
  },
  "--api_key=a;b\\ CANARYZQ": {
    "unit": "--api_key=[REDACTED];b\\ CANARYZQ",
    "boundary": "[REDACTED] CANARYZQ"
  },
  "-token=a&b\"c CANARYZQ\"": {
    "unit": "-token=[REDACTED]&b\"c CANARYZQ\"",
    "boundary": "[REDACTED] CANARYZQ\""
  },
  "--secret=a}b\\ CANARYZQ": {
    "unit": "--secret=[REDACTED]}b\\ CANARYZQ",
    "boundary": "[REDACTED] CANARYZQ"
  },
  "-Password\t'Bearer \"'\n\"\"'\ndZQ\"": {
    "unit": "-Password\t[REDACTED]",
    "boundary": "-Password\t'[REDACTED]'\ndZQ\""
  },
  "run \"--password=abc,\\\"one CANARYZQ\\\"\"": {
    "unit": "run \"--password=[REDACTED],\\\"one CANARYZQ\\\"\"",
    "boundary": "run [REDACTED] CANARYZQ\\\"\""
  },
  "\"run\\u0020--password CANARYZQ\"": {
    "unit": "\"run\\u0020--password CANARYZQ\"",
    "boundary": "\"run\\u0020--password CANARYZQ\""
  },
  "\"run\\u0009--password CANARYZQ\"": {
    "unit": "\"run\\u0009--password CANARYZQ\"",
    "boundary": "\"run\\u0009--password CANARYZQ\""
  },
  "\"run\\u000a--password CANARYZQ\"": {
    "unit": "\"run\\u000a--password CANARYZQ\"",
    "boundary": "\"run\\u000a--password CANARYZQ\""
  },
  "\"run\\u000D--password CANARYZQ\"": {
    "unit": "\"run\\u000D--password CANARYZQ\"",
    "boundary": "\"run\\u000D--password CANARYZQ\""
  },
  "\"run\\u0020--password=abc,\\\"one CANARYZQ\\\"\"": {
    "unit": "\"run\\u0020--password=[REDACTED],\\\"one CANARYZQ\\\"\"",
    "boundary": "[REDACTED] CANARYZQ\\\"\""
  },
  "run.--password=abc,\"one CANARYZQ\"": {
    "unit": "run.--password=[REDACTED],\"one CANARYZQ\"",
    "boundary": "[REDACTED] CANARYZQ\""
  },
  "cmd \"--password=abc\"'one CANARYZQ'": {
    "unit": "cmd \"--password=[REDACTED]\"'one CANARYZQ'",
    "boundary": "cmd [REDACTED] CANARYZQ'"
  },
  "cmd \"--password=abc\"\"x y CANARYZQ\"": {
    "unit": "cmd \"--password=[REDACTED]\"\"x y CANARYZQ\"",
    "boundary": "cmd [REDACTED] y CANARYZQ\""
  },
  "{\"cmd\":\"--password abc\\\" CANARYZQ\"}": {
    "unit": "{\"cmd\":\"--password abc\\\" CANARYZQ\"}",
    "boundary": "{\"cmd\":\"--password abc\\\" CANARYZQ\"}"
  },
  "cmd --password abc\\\"def\"one CANARYZQ\"": {
    "unit": "cmd --password [REDACTED] CANARYZQ\"",
    "boundary": "cmd --password [REDACTED] CANARYZQ\""
  },
  "cmd --password=abc\\\"def\"one CANARYZQ\"": {
    "unit": "cmd --password=[REDACTED] CANARYZQ\"",
    "boundary": "cmd [REDACTED] CANARYZQ\""
  },
  "run.-password=abc,\"one CANARYZQ\"": {
    "unit": "run.-password=[REDACTED],\"one CANARYZQ\"",
    "boundary": "[REDACTED] CANARYZQ\""
  },
  "\"run\\U0020--password CANARYZQ\"": {
    "unit": "\"run\\U0020--password CANARYZQ\"",
    "boundary": "\"run\\U0020--password CANARYZQ\""
  },
  "\"run\\U0020--password=abc,\\\"one CANARYZQ\\\"\"": {
    "unit": "\"run\\U0020--password=[REDACTED],\\\"one CANARYZQ\\\"\"",
    "boundary": "[REDACTED] CANARYZQ\\\"\""
  },
  "run.-password CANARYZQ": {
    "unit": "run.-password CANARYZQ",
    "boundary": "run.-password CANARYZQ"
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
    "unit": "--password [REDACTED] CANARYZQ done",
    "boundary": "--password [REDACTED] CANARYZQ done"
  },
  "--password one\\\ntwoCANARYZQ done": {
    "unit": "--password [REDACTED]\ntwoCANARYZQ done",
    "boundary": "--password [REDACTED]\ntwoCANARYZQ done"
  },
  "--password abc　CANARYZQ end": {
    "unit": "--password [REDACTED]　CANARYZQ end",
    "boundary": "--password [REDACTED]　CANARYZQ end"
  },
  "--password=abc,\"one CANARYZQ\" next": {
    "unit": "--password=[REDACTED],\"one CANARYZQ\" next",
    "boundary": "[REDACTED] CANARYZQ\" next"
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
