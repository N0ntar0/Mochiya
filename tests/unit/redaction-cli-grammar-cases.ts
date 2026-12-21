/**
 * AO-029（Issue #64）: 期待出力の表（AO-004 §4.7 の「6. 期待出力」。59 行）。`redactText` と `redactReturnedText` の期待出力と、経路別の「許容する残留断片」（K の既知の取りこぼし）を固定する。
 * 残留断片は、検査用の目印ではなく、出力に残る値の断片そのもの。物理改行を含む入力は AO-029 を適用しない（R9）ので、出力は AO-029 なしの現行（B）と同じ。
 * 入力はすべて匿名の合成値（PEM の形の入力は、衛生検査に当たらないよう、ハイフンを組み立てる）。表と仕様の同期は、仕様の表から生成した（実装 PR の時点）。
 */
const D = '-'.repeat(5);

export interface CliGrammarCase {
  /** 仕様の表の「区分」。 */
  area: string;
  input: string;
  /** `redactText` の期待出力。 */
  unit: string;
  /** `redactReturnedText` の期待出力。 */
  boundary: string;
  /** 許容する残留断片（`redactText`）。出力に、この断片が残る。 */
  residualUnit: readonly string[];
  /** 許容する残留断片（`redactReturnedText`）。 */
  residualBoundary: readonly string[];
}

export const CLI_GRAMMAR_CASES: readonly CliGrammarCase[] = [
  {"area": "1 連結・エスケープ", "input": "--password abc\"one CANARY\"", "unit": "--password [REDACTED]", "boundary": "--password [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "1 連結・エスケープ", "input": "--password abc\\\"def\"one CANARY\"", "unit": "--password [REDACTED]", "boundary": "--password [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "1 連結・エスケープ", "input": "cmd \"--password=abc\"'one CANARY'", "unit": "cmd \"--password=[REDACTED]", "boundary": "cmd [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "1 連結・エスケープ", "input": "cmd \"--password=abc\"\"x y C\"", "unit": "cmd \"--password=[REDACTED]", "boundary": "cmd \"[REDACTED]\"", "residualUnit": [], "residualBoundary": []},
  {"area": "2 `=` 形・区切り", "input": "--password=abc,\"one CANARY\"", "unit": "--password=[REDACTED]", "boundary": "[REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "2 `=` 形・区切り", "input": "--password=abc,one\\ CANARY", "unit": "--password=[REDACTED]", "boundary": "[REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "2 `=` 形・区切り", "input": "\"run\\u0020--password CANARY\"", "unit": "\"run\\u0020--password [REDACTED]", "boundary": "\"run\\u0020--password [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "2 `=` 形・区切り", "input": "\"run\\n--password CANARY\"", "unit": "\"run\\n--password [REDACTED]", "boundary": "\"run\\n--password [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "3 全体を引用", "input": "cmd \"--password=abc CANARY\"", "unit": "cmd \"--password=[REDACTED]\"", "boundary": "cmd \"[REDACTED]\"", "residualUnit": [], "residualBoundary": []},
  {"area": "4 区画の内外", "input": "const args = [\"--password=abc\", \"--verbose\"];\nconsole.log(\"done\");", "unit": "const args = [\"--password=[REDACTED]\", \"--verbose\"];\nconsole.log(\"done\");", "boundary": "const args = [REDACTED] \"--verbose\"];\nconsole.log(\"done\");", "residualUnit": [], "residualBoundary": []},
  {"area": "4 区画の内外", "input": "{\"msg\":\"x --password=abc\" , \"user\":\"KEEP\"}", "unit": "{\"msg\":\"x --password=[REDACTED]\" , \"user\":\"KEEP\"}", "boundary": "{\"msg\":\"x [REDACTED] , \"user\":\"KEEP\"}", "residualUnit": [], "residualBoundary": []},
  {"area": "4 区画の内外", "input": "cmd --quote '\"' --password abc\", CANARY\" --quote '\"'", "unit": "cmd --quote '\"' --password [REDACTED] --quote '\"'", "boundary": "cmd --quote '\"' --password [REDACTED] --quote '\"'", "residualUnit": [], "residualBoundary": []},
  {"area": "7 argv 配列", "input": "[\"--password\", \"C\"]", "unit": "[\"--password\", \"[REDACTED]\"]", "boundary": "[\"--password\", \"[REDACTED]\"]", "residualUnit": [], "residualBoundary": []},
  {"area": "7 argv 配列", "input": "{\"args\":[\"--token\",\"CANARY\"]}", "unit": "{\"args\":[\"--token\",\"[REDACTED]\"]}", "boundary": "{\"args\":[\"--token\",\"[REDACTED]\"]}", "residualUnit": [], "residualBoundary": []},
  {"area": "追記（R6 の取りこぼし）", "input": "--password abc\\ CANARY", "unit": "--password [REDACTED]", "boundary": "--password [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "追記（R6 の取りこぼし）", "input": "--password　CANARY", "unit": "--password　[REDACTED]", "boundary": "--password　[REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "1 シェルのエスケープ + 引用（R1 の H1）", "input": "--password=a,\\\"\"b\\\" CANARY\"", "unit": "--password=[REDACTED]", "boundary": "[REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "2 JSON に包んだ行継続", "input": "\"--password one\\\\\\ntwoCANARY\"", "unit": "\"--password [REDACTED]", "boundary": "\"--password [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "2 JSON に包んだ行継続", "input": "\"--password=abc,one\\\\\\ntwoCANARY KEEP\"", "unit": "\"--password=[REDACTED]\"", "boundary": "\"[REDACTED]\"", "residualUnit": [], "residualBoundary": []},
  {"area": "2 JSON 空白とシェルのエスケープ（対象外 K9）", "input": "--api_key one\\twoCANARY KEEP", "unit": "--api_key [REDACTED]\\twoCANARY KEEP", "boundary": "--api_key [REDACTED]\\twoCANARY KEEP", "residualUnit": ["\\twoCANARY"], "residualBoundary": ["\\twoCANARY"]},
  {"area": "2 JSON 空白とシェルのエスケープ（対象外 K9）", "input": "--password -one\\twoCANARY KEEP", "unit": "--password [REDACTED] KEEP", "boundary": "--password [REDACTED] KEEP", "residualUnit": [], "residualBoundary": []},
  {"area": "7 argv 配列（同じ物理行）", "input": "[\"--password\", \"CANARY\", \"--verbose\"]", "unit": "[\"--password\", \"[REDACTED]\", \"--verbose\"]", "boundary": "[\"--password\", \"[REDACTED]\", \"--verbose\"]", "residualUnit": [], "residualBoundary": []},
  {"area": "7 argv 配列（同じ物理行）", "input": "[\"--password\", \"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy\"]", "unit": "[\"--password\", \"[REDACTED]\"]", "boundary": "[\"--password\", [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "7 argv 配列（同じ物理行。返却境界の語全体の置換）", "input": "KEEP[\"--password\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy\"]", "unit": "KEEP[\"--password\",\"[REDACTED]\"]", "boundary": "[REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "2 JSON 空白とシェルのエスケープ（対象外 K9）", "input": "--password=abc,one\\twoCANARY", "unit": "--password=[REDACTED]\\twoCANARY", "boundary": "[REDACTED]", "residualUnit": ["\\twoCANARY"], "residualBoundary": []},
  {"area": "4 展開（対象外 K8）", "input": "--password $(cat file)", "unit": "--password [REDACTED] file)", "boundary": "--password [REDACTED] file)", "residualUnit": ["file)"], "residualBoundary": ["file)"]},
  {"area": "対象外 K3（語の途中）", "input": "x--password CANARY", "unit": "x--password CANARY", "boundary": "x--password CANARY", "residualUnit": ["CANARY"], "residualBoundary": ["CANARY"]},
  {"area": "対象外 K4（引用符なし・`,` なし）", "input": "[\"--password\", value]", "unit": "[\"--password\", value]", "boundary": "[\"--password\", value]", "residualUnit": ["value"], "residualBoundary": ["value"]},
  {"area": "対象外 K4（引用符なし・`,` なし）", "input": "\"--password\" \"abc\"", "unit": "\"--password\" \"abc\"", "boundary": "\"--password\" \"abc\"", "residualUnit": ["abc"], "residualBoundary": ["abc"]},
  {"area": "対象外 K5（短縮形・`:`）", "input": "-p CANARY", "unit": "-p CANARY", "boundary": "-p CANARY", "residualUnit": ["CANARY"], "residualBoundary": ["CANARY"]},
  {"area": "対象外 K5（短縮形・`:`）", "input": "--password:abc", "unit": "--password:[REDACTED]", "boundary": "[REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "2 JSON の中の閉じのない `\\\"`（対象外 K10）", "input": "{\"cmd\":\"--password abc\\\" CANARY\"}", "unit": "{\"cmd\":\"--password [REDACTED] CANARY\"}", "boundary": "{\"cmd\":\"--password [REDACTED] CANARY\"}", "residualUnit": [" CANARY"], "residualBoundary": [" CANARY"]},
  {"area": "5 次の行（AO-029 は足さない）", "input": "args=\"--password=abc\"\nname=KEEP", "unit": "args=\"--password=[REDACTED]\"\nname=KEEP", "boundary": "[REDACTED]\nname=KEEP", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（AO-029 は足さない）", "input": "args=\"--password=don't\"\nname='KEEP'", "unit": "args=\"--password=[REDACTED]\"\nname='KEEP'", "boundary": "[REDACTED]\nname='KEEP'", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（AO-029 は足さない）", "input": "--password abc\\\n    name=KEEP", "unit": "--password [REDACTED]", "boundary": "--password [REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（base が伏せる）", "input": "--password \"abc\ndef CANARY\"", "unit": "--password \"[REDACTED]\"", "boundary": "--password \"[REDACTED]\"", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行の引用（対象外 K1）", "input": "cmd \"--password=abc\ndef CANARY\"", "unit": "cmd \"--password=[REDACTED]\ndef CANARY\"", "boundary": "cmd [REDACTED]\ndef CANARY\"", "residualUnit": ["def CANARY\""], "residualBoundary": ["def CANARY\""]},
  {"area": "5 次の行の引用（対象外 K1）", "input": "--password=abc\"def\nghi\" CANARY", "unit": "--password=[REDACTED]\nghi\" CANARY", "boundary": "[REDACTED]\nghi\" CANARY", "residualUnit": ["ghi\" CANARY"], "residualBoundary": ["ghi\" CANARY"]},
  {"area": "5 次の行の引用（対象外 K1）", "input": "--password 'abc def\nKEEP", "unit": "--password [REDACTED] def\nKEEP", "boundary": "--password [REDACTED] def\nKEEP", "residualUnit": ["def"], "residualBoundary": ["def"]},
  {"area": "5 次の行（base が伏せる）", "input": "--password=\"abc\ndef CANARY\"", "unit": "--password=\"[REDACTED]\"", "boundary": "[REDACTED]", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行への継続（対象外 K11）", "input": "--password one\\\ntwoCANARY", "unit": "--password [REDACTED]\ntwoCANARY", "boundary": "--password [REDACTED]\ntwoCANARY", "residualUnit": ["CANARY", "two"], "residualBoundary": ["CANARY", "two"]},
  {"area": "5 次の行への継続（対象外 K11）", "input": "password=one\\\ntwoCANARY", "unit": "password=[REDACTED]\ntwoCANARY", "boundary": "[REDACTED]\ntwoCANARY", "residualUnit": ["CANARY", "two"], "residualBoundary": ["CANARY", "two"]},
  {"area": "5 次の行への継続（対象外 K11）", "input": "--password one\\\nCANARY KEEP", "unit": "--password [REDACTED]\nCANARY KEEP", "boundary": "--password [REDACTED]\nCANARY KEEP", "residualUnit": ["CANARY"], "residualBoundary": ["CANARY"]},
  {"area": "7 次の行の argv（対象外 K12）", "input": "[\n  \"--password\",\n  \"CANARY\",\n  \"--verbose\"\n]", "unit": "[\n  \"--password\",\n  \"CANARY\",\n  \"--verbose\"\n]", "boundary": "[\n  \"--password\",\n  \"CANARY\",\n  \"--verbose\"\n]", "residualUnit": ["CANARY"], "residualBoundary": ["CANARY"]},
  {"area": "7 次の行の argv（対象外 K12）", "input": "[\"--password\",\n \"CANARY\"\n]\nKEEPNEXT", "unit": "[\"--password\",\n \"CANARY\"\n]\nKEEPNEXT", "boundary": "[\"--password\",\n \"CANARY\"\n]\nKEEPNEXT", "residualUnit": ["CANARY"], "residualBoundary": ["CANARY"]},
  {"area": "5 次の行（AO-029 は足さない）", "input": "Bearer \"--api_key one\\\nCANARY\",　KEEP", "unit": "Bearer \"[REDACTED]\",　KEEP", "boundary": "Bearer \"[REDACTED]\",　KEEP", "residualUnit": [], "residualBoundary": []},
  {"area": "4 前の行の引用符・値が閉じる形", "input": "cmd \"--password=x\" \"other\\\nKEEP SECOND\"", "unit": "cmd \"--password=[REDACTED]\" \"other\\\nKEEP SECOND\"", "boundary": "cmd \"[REDACTED]\" \"other\\\nKEEP SECOND\"", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--password -x\\\n    name=KEEP", "unit": "--password -x\\\n    name=KEEP", "boundary": "--password -x\\\n    name=KEEP", "residualUnit": ["x"], "residualBoundary": ["x"]},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--api_key \"Bearer 'x\"\ny',KEEP\" SECOND", "unit": "--api_key \"Bearer '[REDACTED]',KEEP\" SECOND", "boundary": "--api_key \"Bearer '[REDACTED]',KEEP\" SECOND", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": `--api_key ${D}BEGIN PRIVATE KEY${D}\n${D}END PRIVATE KEY${D},KEEP SECOND`, "unit": "--api_key [REDACTED:PRIVATE_KEY],KEEP SECOND", "boundary": "--api_key [REDACTED:PRIVATE_KEY],KEEP SECOND", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--api_key \"abc\\\nBearer abc\"one KEEP\" --api_key CANARY", "unit": "--api_key \"abc\\\nBearer [REDACTED]\"one KEEP\" --api_key CANARY", "boundary": "--api_key \"abc\\\nBearer [REDACTED]\"one KEEP\" --api_key CANARY", "residualUnit": ["CANARY"], "residualBoundary": ["CANARY"]},
  {"area": "対象外 K14（既存の伏せ字を含む入力）", "input": "--api_key abc[REDACTED]CANARY", "unit": "--api_key abc[REDACTED]CANARY", "boundary": "--api_key abc[REDACTED]CANARY", "residualUnit": ["abc", "CANARY"], "residualBoundary": ["abc", "CANARY"]},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--api_key \"Token 'x\"\ny',KEEP\" SECOND", "unit": "--api_key \"Token '[REDACTED]',KEEP\" SECOND", "boundary": "--api_key \"Token '[REDACTED]',KEEP\" SECOND", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--api_key \"abc\\\nBearer abc\"one KEEP\"\nTHIRD line", "unit": "--api_key \"abc\\\nBearer [REDACTED]\"one KEEP\"\nTHIRD line", "boundary": "--api_key \"abc\\\nBearer [REDACTED]\"one KEEP\"\nTHIRD line", "residualUnit": ["abc"], "residualBoundary": ["abc"]},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--api_key \"abc\\\r\nBearer abc\"one KEEP\"\r\nTHIRD line", "unit": "--api_key \"abc\\\r\nBearer [REDACTED]\"one KEEP\"\r\nTHIRD line", "boundary": "--api_key \"abc\\\r\nBearer [REDACTED]\"one KEEP\"\r\nTHIRD line", "residualUnit": ["abc"], "residualBoundary": ["abc"]},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--api_key CANARY\n    name=KEEP", "unit": "--api_key CANARY\n    name=KEEP", "boundary": "--api_key CANARY\n    name=KEEP", "residualUnit": ["CANARY"], "residualBoundary": ["CANARY"]},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--api_key \"Bearer 'x\"\ny',KEEP SECOND", "unit": "--api_key \"Bearer '[REDACTED]',KEEP SECOND", "boundary": "--api_key \"Bearer '[REDACTED]',KEEP SECOND", "residualUnit": [], "residualBoundary": []},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--password abc\\ def\n    name=KEEP", "unit": "--password [REDACTED] def\n    name=KEEP", "boundary": "--password [REDACTED] def\n    name=KEEP", "residualUnit": ["def"], "residualBoundary": ["def"]},
  {"area": "5 次の行（複数行の入力は AO-029 なし。R9）", "input": "--password abc\\ def\n\tKEEP", "unit": "--password [REDACTED] def\n\tKEEP", "boundary": "--password [REDACTED] def\n\tKEEP", "residualUnit": ["def"], "residualBoundary": ["def"]},
];
