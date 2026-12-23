"use strict";

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-order-eta-test-"));
process.env.ORDER_TICKER = "false";

const eta = require("../src/services/order-eta");

describe("order-eta", () => {
  beforeEach(() => {
    eta._reset();
  });

  it("возвращает значения по умолчанию до первых замеров", () => {
    assert.equal(eta.encodeSpeed("v1"), 8);
    assert.equal(eta.encodeSpeed("v1-copy"), 8);
    assert.equal(eta.uploadBps(), 1048576);
    assert.equal(eta.downloadBps(), 2 * 1048576);
  });

  it("recordEncodeSpeed: EWMA, независимость профилей и live-вес 0.05", () => {
    // Первый замер записывается как есть
    assert.equal(eta.recordEncodeSpeed("v1", 10), true);
    assert.equal(eta.encodeSpeed("v1"), 10);

    // Второй замер: old + 0.3 * (v - old), округление до 3 знаков
    assert.equal(eta.recordEncodeSpeed("v1", 12), true);
    assert.equal(eta.encodeSpeed("v1"), Math.round((10 + 0.3 * (12 - 10)) * 1000) / 1000);

    // v1-copy не затронут и считается независимо
    assert.equal(eta.encodeSpeed("v1-copy"), 8);
    assert.equal(eta.recordEncodeSpeed("v1-copy", 20), true);
    assert.equal(eta.encodeSpeed("v1-copy"), 20);

    // live: true использует вес 0.05
    assert.equal(eta.recordEncodeSpeed("v1-copy", 40, { live: true }), true);
    assert.equal(eta.encodeSpeed("v1-copy"), Math.round((20 + 0.05 * (40 - 20)) * 1000) / 1000);
  });

  it("recordEncodeSpeed: отклоняет невалидные значения и неизвестный профиль", () => {
    for (const bad of [0, -1, NaN, "x", 5000]) {
      assert.equal(eta.recordEncodeSpeed("v1", bad), false);
    }
    assert.equal(eta.encodeSpeed("v1"), 8);

    assert.equal(eta.recordEncodeSpeed("unknown", 10), false);
    assert.equal(eta.encodeSpeed("v1"), 8);
  });

  it("recordUploadBps и recordDownloadBps: EWMA и отказ при < 1000", () => {
    assert.equal(eta.recordUploadBps(999), false);
    assert.equal(eta.uploadBps(), 1048576);

    assert.equal(eta.recordUploadBps(2000000), true);
    assert.equal(eta.uploadBps(), 2000000);
    assert.equal(eta.recordUploadBps(3000000), true);
    assert.equal(eta.uploadBps(), Math.round(2000000 + 0.3 * (3000000 - 2000000)));

    assert.equal(eta.recordDownloadBps(500), false);
    assert.equal(eta.downloadBps(), 2 * 1048576);

    assert.equal(eta.recordDownloadBps(4000000), true);
    assert.equal(eta.downloadBps(), 4000000);
    assert.equal(eta.recordDownloadBps(6000000), true);
    assert.equal(eta.downloadBps(), Math.round(4000000 + 0.3 * (6000000 - 4000000)));
  });

  it("roundEta: округление вверх до 5 минут и обработка некорректных значений", () => {
    assert.equal(eta.roundEta(0), 300);
    assert.equal(eta.roundEta(301), 600);
    assert.equal(eta.roundEta(600), 600);
    assert.equal(eta.roundEta(null), null);
    assert.equal(eta.roundEta(-1), null);
  });

  it("fileSeconds и estimate для базового файла v1", () => {
    const file = { duration_s: 3600, size: 0, profile: "v1" };
    const expected = 3600 / 8 + (3600 * 750000) / 1048576;
    assert.equal(eta.fileSeconds(file), expected);

    assert.equal(
      eta.estimate({ ahead: [600], own: [file] }),
      Math.ceil((600 + expected) / 300) * 300
    );
  });

  it("fileSeconds: download_left добавляет время скачивания, progress 0.5 уполовинивает кодирование и выгрузку", () => {
    const base = eta.fileSeconds({ duration_s: 3600, size: 0, profile: "v1" });
    const withDl = eta.fileSeconds({
      duration_s: 3600,
      size: 0,
      profile: "v1",
      download_left: 2 * 1048576 * 100
    });
    assert.equal(withDl - base, 100);

    const half = eta.fileSeconds({ duration_s: 3600, size: 0, profile: "v1", progress: 0.5 });
    assert.equal(half, base * 0.5);
  });

  it("guessDurationS ограничивает длительность диапазоном [1200, 10800]", () => {
    assert.equal(eta.guessDurationS(0), 1200);
    assert.equal(eta.guessDurationS(1000), 1200);
    assert.equal(eta.guessDurationS(1e12), 10800);
  });
});
