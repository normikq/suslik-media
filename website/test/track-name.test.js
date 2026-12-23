"use strict";

// Названия озвучек для плеера: services/track-name.js (master.m3u8)
const test = require("node:test");
const assert = require("node:assert/strict");
const { audioDisplayNames } = require("../src/services/track-name");

test("audioDisplayNames: озвучки без кодека, каналов, битрейта и кода языка; совпавшие различает источник", () => {
  const t = (name, language = "ru") => ({ name, language });
  assert.deepEqual(audioDisplayNames([
    t("Русский (Dub | DD 5.1 @ 640 kbps - Blu-ray EUR)"),
    t("Русский (Dub | DTS 5.1 @ 1509 kbps - Custom)"),
    t("Русский (AVO | DTS 5.1 @ 1509 kbps - Yu.Serbin)"),
    t("Русский (AVO | DTS 5.1 @ 1509 kbps - V.Nazarov)")
  ]), ["Дубляж (Blu-ray EUR)", "Дубляж (Custom)", "Авторский · Yu.Serbin", "Авторский · V.Nazarov"]);
  assert.deepEqual(audioDisplayNames([
    t("Русский (MVO LostFilm)"),
    t("English (Original | DTS-HD MA 5.1)", "en"),
    t("Русский"),
    t("", "")
  ]), ["Многоголосый · LostFilm", "English · Оригинал", "Русский", ""]);
  // одинаковые без источника — с номером
  assert.deepEqual(audioDisplayNames([t("Русский (Dub | AC3 5.1)"), t("Русский (Dub | AAC 2.0)")]), ["Дубляж 1", "Дубляж 2"]);
});

test("audioDisplayNames: сокращения трекеров, язык не русский, пустое", () => {
  const t = (name, language = "ru") => ({ name, language });
  assert.deepEqual(audioDisplayNames([
    t("Русский (ПМ, Кубик в Кубе)"), t("Русский (P | AC3 5.1 | Jaskier)"), t("Русский (A | Гоблин)"),
    t("Русский (L1 - Doctor Joker)"), t("Русский (DD+ 5.1 @ 768 kbps)"), t("English", "en"), t("", "")
  ]), ["Многоголосый · Кубик в Кубе", "Многоголосый · Jaskier", "Авторский · Гоблин", "Одноголосый · Doctor Joker", "Русский", "English", ""]);
});
