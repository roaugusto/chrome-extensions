const test = require("node:test");
const assert = require("node:assert/strict");
const shared = require("../shared.js");

test("parseSyncText parses simple lines", () => {
  const parsed = shared.parseSyncText([
    "image_01 | 16 | On the morning of October 6, 1801",
    "image_02 | 9 | A line of debris hung on the fences"
  ].join("\n"), {
    sourceName: "simple.txt"
  });

  assert.equal(parsed.sourceName, "simple.txt");
  assert.equal(parsed.summary.totalItems, 2);
  assert.equal(parsed.summary.simpleItems, 2);
  assert.equal(parsed.summary.richItems, 0);
  assert.equal(parsed.summary.totalDurationSeconds, 25);
  assert.equal(parsed.items[0].syncId, "image_01");
  assert.equal(parsed.items[0].expectedAssetKey, "01");
  assert.equal(parsed.items[0].durationSeconds, 16);
  assert.equal(parsed.items[0].sourceText, "On the morning of October 6, 1801");
  assert.deepEqual(parsed.items[0].parseIssues, []);
});

test("parseSyncText ignores everything after AUDIO/IMAGES headers", () => {
  const parsed = shared.parseSyncText([
    "image_01 | 16 | On the morning of October 6, 1801, the borough woke",
    "image_02 | 9 | a line of debris hung on the fences",
    "",
    "AUDIO: audio.txt",
    "IMAGES: images.txt",
    "",
    "image_01 | 16 | 00:00",
    "status: OK (score=94.0, window=1)",
    "image: On the morning of October 6, 1801, the borough woke",
    "audio: On the morning of October 6th, 1801, the borough woke",
    "",
    "image_02 | 9 | 00:15",
    "status: OK (score=93.1, window=2)",
    "image: a line of debris hung on the fences",
    "audio: and a line of debris hung on the fences"
  ].join("\n"));

  assert.equal(parsed.summary.totalItems, 2);
  assert.equal(parsed.summary.simpleItems, 2);
  assert.equal(parsed.summary.richItems, 0);
  assert.equal(parsed.items[0].startTimeRaw, "");
  assert.equal(parsed.items[0].syncStatus, "");
  assert.equal(parsed.items[0].sourceText, "On the morning of October 6, 1801, the borough woke");
  assert.equal(parsed.items[0].audioText, "");
});

test("parseSyncText flags invalid and duplicate sequence numbers", () => {
  const parsed = shared.parseSyncText([
    "image_01 | 16 | first",
    "image_01 | 0 | duplicate and invalid duration"
  ].join("\n"));

  assert.equal(parsed.summary.totalItems, 2);
  assert.equal(parsed.summary.invalidItems, 2);
  assert.deepEqual(parsed.summary.duplicateSequenceNumbers, [1]);
  assert.match(parsed.items[1].parseIssues.join(" "), /Duracao ausente ou invalida/);
  assert.match(parsed.items[1].parseIssues.join(" "), /duplicado/);
});

test("matchItemsToAssets maps by numeric file key", () => {
  const parsed = shared.parseSyncText([
    "image_01 | 16 | first",
    "image_02 | 9 | second",
    "image_03 | 11 | third"
  ].join("\n"));

  const result = shared.matchItemsToAssets(parsed.items, [
    { assetName: "01.png", sourceLabel: "01.png@10,10" },
    { assetName: "02.jpg", sourceLabel: "02.jpg@10,20" },
    { assetName: "02.webp", sourceLabel: "02.webp@10,30" }
  ]);

  assert.equal(result.summary.matched, 1);
  assert.equal(result.summary.duplicate, 1);
  assert.equal(result.summary.missing, 1);
  assert.equal(result.summary.readyToRun, false);
  assert.equal(result.matches[0].matchStatus, shared.ITEM_MATCH_STATUS.MATCHED);
  assert.equal(result.matches[1].matchStatus, shared.ITEM_MATCH_STATUS.DUPLICATE);
  assert.equal(result.matches[2].matchStatus, shared.ITEM_MATCH_STATUS.MISSING);
});
