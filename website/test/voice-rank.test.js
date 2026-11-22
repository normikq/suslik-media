'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'suslik-vr-'));
process.env.SESSION_SECRET = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');

const { rank, byRank } = require('../src/services/voice-rank');
const hlsAudio = require('../src/services/hls-audio');

test('rank: дубляж 0, студии 1, другие русские 2, без языка 3, другой язык 4', () => {
  assert.equal(rank({ name: 'Дубляж' }), 0);
  assert.equal(rank({ name: 'x', src: { path: 'Movie.2010.Dub.mka' } }), 0);
  assert.equal(rank({ name: 'Flarrow Films' }), 1);
  assert.equal(rank({ name: 'LostFilm', language: 'ru' }), 1);
  assert.equal(rank({ name: 'HDRezka' }), 1);
  assert.equal(rank({ name: 'Кубик в Кубе' }), 1);
  assert.equal(rank({ name: 'MVO', language: 'ru' }), 2);
  assert.equal(rank({ name: 'Многоголосый' }), 2);
  assert.equal(rank({ name: 'rus', language: 'ru' }), 2);
  assert.equal(rank({ name: 'Commentary' }), 3);
  assert.equal(rank({ name: 'English', language: 'en' }), 4);
  assert.equal(rank({ name: 'Ukr Dub', language: 'uk' }), 4);
});

test('byRank: стабильная сортировка внутри ранга', () => {
  const sorted = byRank([
    { name: 'English', language: 'en' },
    { name: 'MVO', language: 'ru' },
    { name: 'LostFilm' },
    { name: 'Дубляж' },
    { name: 'AVO', language: 'ru' }
  ]);
  assert.deepEqual(
    sorted.map(x => x.name),
    ['Дубляж', 'LostFilm', 'MVO', 'AVO', 'English']
  );
});

test('pickTracks: при 10 озвучках первыми идут русские и студии — из лишних сверх 8 отпадают английские', () => {
  const videoPath = 'Film.2010.1080p/Film.2010.1080p.mkv';
  const list = [
    { type: 'file', path: videoPath, size: 1000, sourceLink: 'https://alldebrid.com/f/v1' }
  ];

  // Сначала 6 английских дорожек
  for (let i = 1; i <= 6; i++) {
    list.push({
      type: 'file',
      path: `Film.2010.1080p/Audio/Film.2010.Eng.Commentary${i}.mka`,
      sourceLink: `https://alldebrid.com/f/a${i}`
    });
  }

  // Затем русские и студии
  const ruFiles = [
    'Film.2010.Rus.Dub.mka',
    'Film.2010.Flarrow.Films.mka',
    'Film.2010.LostFilm.mka',
    'Film.2010.Rus.MVO.mka'
  ];
  ruFiles.forEach((file, idx) => {
    list.push({
      type: 'file',
      path: `Film.2010.1080p/Audio/${file}`,
      sourceLink: `https://alldebrid.com/f/a${7 + idx}`
    });
  });

  const picked = hlsAudio.pickTracks([
    { ad_id: '1', path: videoPath, shift_ms: 0, list, custom: [] }
  ]);

  assert.equal(picked.length, 10);
  const firstFourKeys = picked.slice(0, 4).map(t => t.key);
  assert.match(firstFourKeys[0], /Dub/);
  assert.match(firstFourKeys[1], /Flarrow/);
  assert.match(firstFourKeys[2], /LostFilm/);
  assert.match(firstFourKeys[3], /MVO/);
});

test('названия: файл повторяет имя видео — берётся папка студии, иначе язык; повторы нумеруются', () => {
  const pick = (v, files) => hlsAudio.pickTracks([{
    ad_id: '1',
    path: v,
    shift_ms: 0,
    list: [
      { type: 'file', path: v, size: 1, sourceLink: 'x' },
      ...files.map((p, i) => ({ type: 'file', path: p, size: 1, sourceLink: 's' + i }))
    ],
    custom: []
  }]).map(t => [t.name, t.language]);

  // Папки студий при совпадении имени файла с видео; для generic-папки берётся язык
  assert.deepEqual(
    pick('D/Deadmauvlad Ep 01.mkv', [
      'D/RUS Sound/AniLibria/Deadmauvlad Ep 01 rus.mka',
      'D/RUS Sound/AnimeVost/Deadmauvlad Ep 01 rus.mka',
      'D/Audio/Deadmauvlad Ep 01 eng.mka'
    ]),
    [['AniLibria', 'ru'], ['AnimeVost', 'ru'], ['English', 'en']]
  );

  // Повторяющиеся языковые названия нумеруются
  assert.deepEqual(
    pick('D/Deadmauvlad Ep 01.mkv', [
      'D/Audio/Deadmauvlad Ep 01 rus.mka',
      'D/Audio/Rus2/Deadmauvlad Ep 01 rus.mka',
      'D/Audio/Deadmauvlad Ep 01 FRE.mka'
    ]),
    [['Русская', 'ru'], ['Русская 2', 'ru'], ['Français', 'fr']]
  );

  // Обычный фильм не меняется
  assert.deepEqual(
    pick('M/Movie.2010.1080p.mkv', ['M/Audio/Movie.2010.LostFilm.mka']),
    [['LostFilm', null]]
  );
});

test('уникальность имён не ломает разные названия', () => {
  // Однобуквенные папки A и B не считаются generic — сохраняются как названия
  const picked = hlsAudio.pickTracks([{
    ad_id: '1',
    path: 'D/X.mkv',
    shift_ms: 0,
    list: [
      { type: 'file', path: 'D/X.mkv', size: 1, sourceLink: 'x' },
      { type: 'file', path: 'D/A/X rus.mka', size: 1, sourceLink: 's0' },
      { type: 'file', path: 'D/B/X rus.mka', size: 1, sourceLink: 's1' }
    ],
    custom: []
  }]).map(t => [t.name, t.language]);

  assert.deepEqual(picked, [['A', 'ru'], ['B', 'ru']]);
});
