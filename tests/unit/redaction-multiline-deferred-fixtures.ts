/**
 * AO-027（Issue #61）独立レビュー R10 の親の裁定: **AO-027 の範囲は、その値の行末（改行の手前）を越えない**。行をまたぐ値（折り返し継続行・行をまたぐ引用区画・閉じない引用符の継続・
 * 値のあとの次の行）は、和集合に含まれる base main（`0478823`）の範囲だけが扱い、行をまたぐ値の文法は AO-029（Issue #64）で扱う。
 * 次の表は、R1 以降に AO-027 が行をまたいで伏せていた入力（行をまたぐ値）に対する、**base main の出力**（`redactText` と返却境界）。
 * **これらは漏れを「正しい」とするものではなく、既知の取りこぼしを現状（base main と同じ）に固定する。** #64 で読みを直すときは、この表を正しい期待値に置き換える。
 * 入力はすべて匿名の合成値。出力は base main の出力を一度だけ生成して貼り付けたもの（main と異なる入力は、この PR の出力）。
 */
export const MULTILINE_DEFERRED_MAIN_OUTPUTS: Readonly<Record<string, { unit: string; boundary: string }>> = {
  "password=one\\\ntwoCANARYZQ": {
    "unit": "password=[REDACTED]\ntwoCANARYZQ",
    "boundary": "[REDACTED]\ntwoCANARYZQ"
  },
  "ApiKey:d\\\"Bearer Q\\\\\"\neZQ\\\"": {
    "unit": "ApiKey:[REDACTED]\neZQ\\\"",
    "boundary": "[REDACTED]\neZQ\\\""
  },
  "COOKIE:\"Proxy-Authorization:\\\"\"\nfZQ\"": {
    "unit": "COOKIE:[REDACTED]\nfZQ\"",
    "boundary": "[REDACTED]\nfZQ\""
  },
  "Cookie:\"\"BEARER ZQ\\\"\\\"\n\"eZQ": {
    "unit": "Cookie:[REDACTED]\n\"eZQ",
    "boundary": "[REDACTED]\n\"eZQ"
  },
  "Cookie:\"\"\"Bearer\tZQ\\\"\"\ndZQ\"": {
    "unit": "Cookie:[REDACTED]\ndZQ\"",
    "boundary": "[REDACTED]\ndZQ\""
  },
  "\\\"Authorization\\\":\"Authorization:\\\"\"\ndZQ": {
    "unit": "\\\"Authorization\\\":[REDACTED]\ndZQ",
    "boundary": "[REDACTED]\ndZQ"
  },
  "eAuthorization:\"Authorization:\\\"\\\"'\"\neZQ'": {
    "unit": "eAuthorization:[REDACTED]\neZQ'",
    "boundary": "[REDACTED]\neZQ'"
  },
  "Cookie:\\\"Authorization:d\\\"\naZQ": {
    "unit": "Cookie:[REDACTED]\naZQ",
    "boundary": "[REDACTED]\naZQ"
  },
  "secret\":\"bearer \"token:e\"\"c\n DEMOVALUE\n YeZQ": {
    "unit": "secret\":[REDACTED]\n DEMOVALUE\n YeZQ",
    "boundary": "[REDACTED]"
  },
  "-Password\t\"Bearer \"\n\"\"\"\"\ncZQ\"": {
    "unit": "-Password\t\"[REDACTED]\"",
    "boundary": "-Password\t\"[REDACTED]\"\ncZQ\""
  },
  "eAuthorization:\"Authorization:Q\"\nbZQ\"": {
    "unit": "eAuthorization:[REDACTED]\nbZQ\"",
    "boundary": "[REDACTED]\nbZQ\""
  },
  "eAuthorization:\"Proxy-Authorization:Q\"\ncZQ\"": {
    "unit": "eAuthorization:[REDACTED]\ncZQ\"",
    "boundary": "[REDACTED]\ncZQ\""
  },
  "secret\":Bearer ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret\":Bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret\":Bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret\":Bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret\":Basic ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret\":Basic ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret\":Basic ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret\":Basic ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret\":Token ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret\":Token ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret\":Token ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret\":Token ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret\":bearer ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret\":bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret\":bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret\":bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":Bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":Bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":Bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":Bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":Bearer ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":Bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":Bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":Bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":Basic token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":Basic token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":Basic token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":Basic token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":Basic ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":Basic ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":Basic ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":Basic ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":Token token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":Token token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":Token token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":Token token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":Token ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":Token ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":Token ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":Token ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "\"secret\":bearer ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "\"secret\":bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "\"secret\":bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "\"secret\":bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "\"secret\":[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=Bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=Bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=Bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=Bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=Bearer ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=Bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=Bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=Bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=Basic token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=Basic token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=Basic token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=Basic token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=Basic ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=Basic ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=Basic ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=Basic ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=Token token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=Token token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=Token token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=Token token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=Token ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=Token ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=Token ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=Token ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  },
  "secret=bearer ab\"c\n  DEMOVALUE\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n  DEMOVALUE\n  TAILVALUE"
  },
  "secret=bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\n\tDEMOVALUE\n\tTAILVALUE"
  },
  "secret=bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n  DEMOVALUE\r\n  TAILVALUE"
  },
  "secret=bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE": {
    "unit": "secret=[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE",
    "boundary": "[REDACTED] [REDACTED]\r\n\tDEMOVALUE\r\n\tTAILVALUE"
  }
};

export const MULTILINE_DEFERRED_INPUTS: readonly string[] = [
  "password=one\\\ntwoCANARYZQ",
  "ApiKey:d\\\"Bearer Q\\\\\"\neZQ\\\"",
  "COOKIE:\"Proxy-Authorization:\\\"\"\nfZQ\"",
  "Cookie:\"\"BEARER ZQ\\\"\\\"\n\"eZQ",
  "Cookie:\"\"\"Bearer\tZQ\\\"\"\ndZQ\"",
  "\\\"Authorization\\\":\"Authorization:\\\"\"\ndZQ",
  "eAuthorization:\"Authorization:\\\"\\\"'\"\neZQ'",
  "Cookie:\\\"Authorization:d\\\"\naZQ",
  "secret\":\"bearer \"token:e\"\"c\n DEMOVALUE\n YeZQ",
  "-Password\t\"Bearer \"\n\"\"\"\"\ncZQ\"",
  "eAuthorization:\"Authorization:Q\"\nbZQ\"",
  "eAuthorization:\"Proxy-Authorization:Q\"\ncZQ\"",
  "secret\":Bearer ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret\":Bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret\":Bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret\":Bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret\":Basic ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret\":Basic ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret\":Basic ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret\":Basic ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret\":Token ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret\":Token ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret\":Token ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret\":Token ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret\":bearer ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret\":bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret\":bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret\":bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":Bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":Bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":Bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":Bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":Bearer ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":Bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":Bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":Bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":Basic token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":Basic token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":Basic token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":Basic token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":Basic ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":Basic ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":Basic ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":Basic ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":Token token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":Token token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":Token token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":Token token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":Token ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":Token ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":Token ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":Token ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "\"secret\":bearer ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "\"secret\":bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "\"secret\":bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "\"secret\":bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=Bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "secret=Bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=Bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=Bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=Bearer ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret=Bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=Bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=Bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=Basic token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "secret=Basic token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=Basic token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=Basic token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=Basic ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret=Basic ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=Basic ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=Basic ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=Token token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "secret=Token token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=Token token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=Token token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=Token ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret=Token ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=Token ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=Token ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=bearer token:\"\"\n  DEMOVALUE\n  TAILVALUE",
  "secret=bearer token:\"\"\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=bearer token:\"\"\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=bearer token:\"\"\r\n\tDEMOVALUE\r\n\tTAILVALUE",
  "secret=bearer ab\"c\n  DEMOVALUE\n  TAILVALUE",
  "secret=bearer ab\"c\n\tDEMOVALUE\n\tTAILVALUE",
  "secret=bearer ab\"c\r\n  DEMOVALUE\r\n  TAILVALUE",
  "secret=bearer ab\"c\r\n\tDEMOVALUE\r\n\tTAILVALUE"
];
