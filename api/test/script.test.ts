import assert from "node:assert/strict";
import { test } from "node:test";
import { indexScript, markdownForReading, markdownToScript, scriptExcerpt } from "../src/script.js";
import type { Word } from "../src/transcript.js";

// ---------------------------------------------------------------------------------------------
// Markdown -> Markdown to render for the narrator

test("reading: shortcodes go, code shortcodes become fenced blocks, embeds leave a note, the repeated title is dropped", () => {
  const markdown = [
    "# My  Post", "", "Intro with **bold** and a [link](https://example.com).", "",
    "{{< highlight go \"linenos=table\" >}}", "func main() {}", "{{< /highlight >}}", "",
    "{{< youtube abc123 >}}", "", "{{% notice tip %}}", "Keep *this* text.", "{{% /notice %}}", "",
    "<!-- more -->", "## Next", "", "```js", "const a = 1;", "```", "", "- one", "- two",
  ].join("\r\n");
  assert.equal(markdownForReading(markdown, "my post"), [
    "Intro with **bold** and a [link](https://example.com).", "",
    "````go", "func main() {}", "````", "",
    "*(youtube embed)*", "", "Keep *this* text.", "",
    "## Next", "", "```js", "const a = 1;", "```", "", "- one", "- two",
  ].join("\n"));
  // A first heading that is not the title stays; with no title nothing is dropped.
  assert.equal(markdownForReading("# Other\n\nText", "My post"), "# Other\n\nText");
  assert.equal(markdownForReading("# My post\n\nText"), "# My post\n\nText");
  assert.equal(markdownForReading(""), "");
});

// ---------------------------------------------------------------------------------------------
// Markdown -> script

test("script: code fences, shortcodes and their code, images and HTML are dropped", () => {
  const markdown = [
    "## Why DynamoDB?",
    "",
    "We store **every order** in _one table_.",
    "",
    "```js",
    "const table = new Table('orders'); // not read aloud",
    "```",
    "",
    "~~~",
    "aws dynamodb scan",
    "~~~",
    "",
    "{{< highlight python >}}",
    "print('also code')",
    "{{< /highlight >}}",
    "",
    "{{< callout type=\"tip\" >}}Keep the partition key small.{{< /callout >}}",
    "",
    "{{% notice %}}A notice.{{% /notice %}}",
    "",
    "{{< youtube abc123 >}}",
    "",
    "![A diagram of the table](/images/table.png \"Table\")",
    "",
    "<div class=\"note\">Read this <em>carefully</em>.</div>",
    "<!-- an editor's comment -->",
    "<script>track()</script>",
  ].join("\n");
  assert.equal(markdownToScript(markdown), [
    "Why DynamoDB?",
    "We store every order in one table.",
    "Keep the partition key small.",
    "A notice.",
    "Read this carefully.",
  ].join("\n\n"));
});

test("script: links keep their text and lose the URL; bare URLs, reference definitions and footnotes go", () => {
  const markdown = [
    "Read [the AWS docs](https://docs.aws.amazon.com/x \"Docs\") or [my last post][prev] at <https://example.com>.",
    "See https://readysetcloud.io/blog for more.[^1]",
    "",
    "[prev]: https://example.com/prev",
    "[^1]: A footnote.",
  ].join("\n");
  assert.equal(markdownToScript(markdown), "Read the AWS docs or my last post at. See for more.");
});

test("script: heading, list, quote and emphasis markup go; inline code, snake_case and arithmetic stay", () => {
  const markdown = [
    "# Title #",
    "Setext heading",
    "===",
    "> A quote with __bold__ and *italic* and ~~struck~~ text.",
    "- one `kubectl` item",
    "2. a task_name and 2*3*4",
    "- [x] done",
    "",
    "---",
    "",
    "Tom &amp; Jerry&#39;s &quot;show&quot;&nbsp;here",
  ].join("\n");
  assert.equal(markdownToScript(markdown), [
    "Title Setext heading",
    "A quote with bold and italic and struck text. one kubectl item a task_name and 2*3*4 done",
    "Tom & Jerry's \"show\" here",
  ].join("\n\n"));
});

test("script: tables are dropped; a post of only code has no script", () => {
  assert.equal(markdownToScript("Before.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter."), "Before.\n\nAfter.");
  assert.equal(markdownToScript("```\ncode\n```\n![x](y.png)\n{{< gist a b >}}"), "");
});

// ---------------------------------------------------------------------------------------------
// Alignment

const SCRIPT = [
  "Serverless applications scale to zero when nobody uses them, which keeps the bill small for side projects.",
  "The first thing to decide is where state lives. I keep orders in Amazon DynamoDB with a single table design, and the partition key is the customer.",
  "Next comes the API. Amazon API Gateway hands each request to an AWS Lambda function written in TypeScript, and Step Functions coordinates the slow parts.",
  "Observability is the third piece. Structured logs go to CloudWatch, and traces go to AWS X-Ray so you can follow one request end to end.",
  "Finally, deployments run from GitHub Actions with OIDC, so no long-lived keys sit in the repository at all.",
].join("\n\n");
const index = indexScript(SCRIPT);

/** Transcript words from text, one per space-separated token. */
const said = (text: string): Word[] => text.split(/\s+/).filter(Boolean).map((t, i) => ({ text: t, start: i, end: i + 0.5, confidence: 0.9 }));
const excerpt = (text: string) => scriptExcerpt(index, said(text), 0, said(text).length);

test("align: words read in order find their paragraph, misheard names and all, with the script's spelling", () => {
  const found = excerpt("next comes the API amazon a p i gateway hands each request to an AWS lamb da function written in type script and step functions coordinates the slow parts");
  assert.ok(found, "found");
  assert.match(found, /Amazon API Gateway hands each request to an AWS Lambda function written in TypeScript/);
  assert.doesNotMatch(found, /deployments run from GitHub/, "far-away text is not included");
});

test("align: a skipped section is not part of the excerpt", () => {
  // Reads the end of the first paragraph, skips the second and third, then reads the fourth.
  const found = excerpt("Observability is the third piece. Structured logs go to cloud watch, and traces go to AWS x ray so you can follow one request end to end.");
  assert.ok(found);
  assert.match(found, /Structured logs go to CloudWatch/);
  assert.doesNotMatch(found, /single table design/);
});

test("align: an ad-lib with no counterpart in the script finds nothing", () => {
  assert.equal(excerpt("okay so before we go on let me tell you about my weekend because my dog ate a sock and we spent all of saturday at the vet which was not fun"), undefined);
  assert.equal(excerpt("um yeah"), undefined, "too short to place");
});

test("align: a repeated take of one sentence still finds it", () => {
  const found = excerpt("the first thing to decide is where state lives the first thing to decide uh is where state lives I keep orders in amazon dynamo db with a single table design");
  assert.ok(found);
  assert.match(found, /The first thing to decide is where state lives\. I keep orders in Amazon DynamoDB/);
});

test("align: an ad-lib in the middle of read text still places the chunk", () => {
  const found = excerpt("Finally, deployments run from GitHub Actions, and honestly this took me a whole weekend to set up the first time, with OIDC so no long lived keys sit in the repository at all");
  assert.ok(found);
  assert.match(found, /GitHub Actions with OIDC/);
});
