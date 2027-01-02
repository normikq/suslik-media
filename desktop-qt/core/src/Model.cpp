#include "suslik/core/Model.h"
#include "JsonOpt.h"

#include <QDate>
#include <QJsonArray>
#include <QJsonValue>
#include <QRegularExpression>
#include <QSet>
#include <algorithm>
#include <climits>
#include <cmath>
#include <map>
#include <tuple>
#include <vector>

// Регулярные выражения — те же, что в Model.kt. PCRE2 без UCP ведёт себя как Java здесь: \d, \s, \b — только ASCII,
// а [\p{L}\p{N}] и регистр без учёта (в UTF-режиме) — по всему Юникоду, как Kotlin с IGNORE_CASE (UNICODE_CASE).

namespace suslik::core {

using namespace json;

namespace {

using RE = QRegularExpression;

RE rx(const QString &pattern, bool ic = false) {
    RE re(pattern, ic ? RE::CaseInsensitiveOption : RE::NoPatternOption);
    re.optimize();
    return re;
}

bool contains(const RE &re, const QString &s) { return re.match(s).hasMatch(); }

QString replaced(QString s, const RE &re, const QString &with) { return s.replace(re, with); }

bool isBlank(const QString &s) { return s.trimmed().isEmpty(); }
QString ifBlank(const QString &s, const QString &other) { return isBlank(s) ? other : s; }

QString substringAfterLast(const QString &s, QChar c) {
    const auto i = s.lastIndexOf(c);
    return i < 0 ? s : s.mid(i + 1);
}
QString substringBeforeLast(const QString &s, QChar c, const QString &missing) {
    const auto i = s.lastIndexOf(c);
    return i < 0 ? missing : s.left(i);
}
QString substringBefore(const QString &s, QChar c) {
    const auto i = s.indexOf(c);
    return i < 0 ? s : s.left(i);
}

QString basename(const QString &path) { return substringAfterLast(QString(path).replace(QLatin1Char('\\'), QLatin1Char('/')), QLatin1Char('/')); }

QString pad2(int n) { return QString::number(n).rightJustified(2, QLatin1Char('0')); }

// ---- те же правила, что на сайте (buildPlaylist / parseEpisode / escapeTitle) ----

const QString NB = QStringLiteral(R"((?<![\p{L}\p{N}]))");
const QString NA = QStringLiteral(R"((?![\p{L}\p{N}]))");

const RE VIDEO_EXT = rx(QStringLiteral(R"(\.(mkv|mp4|avi|mov|webm|m4v|m2ts|ts|iso)$)"), true);
const RE SAMPLE = rx(QStringLiteral(R"((^|[/._ -])sample([/._ -]|$))"), true);
const RE NAT_TOKEN = rx(QStringLiteral(R"(\d+|\D+)"));
const RE DIR_SEASON = rx(QStringLiteral(R"((?:^|/)(?:season|сезон)[ ._-]?(\d{1,2})(?:/|$))"), true);
const RE DIR_S = rx(QStringLiteral(R"((?:^|/)S(\d{1,2})(?:/|$))"), true);
const RE ANY_SEASON = rx(QStringLiteral(R"((?:season|сезон)[ ._-]?(\d{1,2}))"), true);
const RE SXXEYY = rx(QStringLiteral(R"(S(\d{1,2})[ ._-]?E(\d{1,3}))"), true);
const RE NXNN = rx(QStringLiteral(R"((?:^|[^\d])(\d{1,2})x(\d{2,3})(?!\d))"), true);
const RE EP_WORD = rx(QStringLiteral(R"((?:^|[^a-z0-9а-я])(?:e|ep|episode|серия)[ ._-]?(\d{1,3})(?!\d))"), true);
const RE LEAD_NUM = rx(QStringLiteral(R"(^\s*(\d{1,3})(?=[ ._-]))"));
const RE UNICODE_SPACES = rx(QStringLiteral(R"([\x{00a0}\x{1680}\x{2000}-\x{200a}\x{202f}\x{205f}\x{3000}])"));
const RE NAME_SEASON_EP_RANGE = rx(QStringLiteral(
    R"((\d{1,2}[ ._]*(?:-?(?:й|ый|ий|st|nd|rd|th))?[ ._]*(?:season|сезон))\s*:\s*\d{1,3}\s*[-–]\s*\d{1,3}(?:\s*(?:сери\p{L}*|эпиз\p{L}*|ep(?:isodes?)?))?(?:\s+из\s+(?:\d{1,3}|xx|\?+))?)"), true);
const RE NAME_SEASON_RANGE = rx(QStringLiteral(
    R"((?:season|сезон)[a-zа-яё]*[ ._:]*\d{1,2}[ ._]*[-–][ ._]*\d|\d[ ._]*[-–][ ._]*\d{1,2}[ ._]*(?:-?[a-zа-яё]{1,2}[ ._]*)?(?:season|сезон)|(?:^|[^a-zа-яё0-9])s\d{1,2}[ ._]*[-–][ ._]*s?\d)"), true);
const RE NAME_SEASON = rx(QStringLiteral(
    R"((?:^|[^a-zа-яё0-9])s(\d{1,2})(?=e\d|[^a-zа-яё0-9]|$)|(?:season|сезон)[ ._:]*(\d{1,2})(?!\d)|(?:^|\D)(\d{1,2})[ ._]*(?:-?(?:й|ый|ий|st|nd|rd|th))?[ ._]*(?:season|сезон)(?![a-zа-яё0-9]))"), true);
const RE BARE_BRACKETS = rx(QStringLiteral(R"(\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\})"));
const RE BARE_NOT_SEASON_PASS1 = rx(QStringLiteral(
    R"((?:2160|1080|720|480|576)[pi]|[xh][ ._-]?26[45]|(?<!\d)\d+(?:[.,]\d+)?[ -]?(?:fps|kbps|mbps|bit|gb|mb)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?:[248]k|uhd|3d|av1|hevc|avc|xvid|hdr10?\+?|sdr|dv|dovi|remux|bdrip|dcp[- ]?rip|bdremux|brrip|web[ ._-]?dl|web[ ._-]?rip|blu[ ._-]?ray|hdtv|dvdrip|aac|ac3|eac3|dts(?:-?hd)?|truehd|atmos|flac|mp3|opus)(?![\p{L}\p{N}])|(?<!\d)(?:19|20)\d{2}(?!\d))"), true);
const RE BARE_NOT_SEASON_AUDIO = rx(QStringLiteral(R"((?:^|[^0-9])[1-9]\.[01](?!\d))"));
const RE BARE_BRACKET_RELEASE_WORDS = rx(QStringLiteral(
    R"((?<![\p{L}\p{N}])(?:rus|eng|jap|jpn|ukr|ger|fra|spa|ita|kor|chi|sub|subs|multi(?:-\d+)?|dub|mvo|dvo|lvo|avo|raw|raws|proper|repack|limited|internal|hybrid|upscale|ai|web|dl|rip|bd|tv|hdr|dolby|vision|amzn|nf|dsnp|hmax|yts|rarbg|p\d+|v\d+|г\.?)(?![\p{L}\p{N}]))"), true);
const RE BARE_BRACKET_LEFTOVER = rx(QStringLiteral(R"([\p{L}\p{N}])"));
const RE BARE_DIGIT_DOT_DIGIT = rx(QStringLiteral(R"((\d)\.(\d))"));
const RE BARE_DOT_SENTINEL = rx(QStringLiteral(R"(\x{0001})"));
const RE BARE_TRAILING_NUM = rx(QStringLiteral(R"(^(.+?)[\s_-]+(\d{1,2})$)"));
const RE BARE_PART_TAIL = rx(QStringLiteral(
    R"((?<![\p{L}\p{N}])(?:part|pt|часть|ч|cour|vol(?:ume)?|том|chapter|глава)\.?$)"), true);
const RE BARE_EDGE_PUNCT = rx(QStringLiteral(R"(^[\s:;,|/–—-]+|[\s:;,|/–—-]+$)"));
const RE DOTS = rx(QStringLiteral("[._]+"));
const RE BRACKETS = rx(QStringLiteral(R"([\[\](){}])"));
const RE SPACES = rx(QStringLiteral(R"(\s+)"));

const QString COLLECTION_STRONG_P = NB + QStringLiteral(
    R"((?:(?:кино)?(?:трилоги[яи]|дилоги[яи]|тетралоги[яи]|квадр[ио]логи[яи]|пенталоги[яи]|гексалоги[яи]|франшиз[аеы])|киносаг[аеиы]|trilogy|duology|dilogy|tetralogy|quadrilogy|franchise|\d{1,2}\s*[-–—]?\s*(?:в|in)\s*1|все\s+части|все\s+фильмы|\d{1,2}\s+фильм(?:а|ов)))") + NA;
const QString COLLECTION_WEAK_P = NB + QStringLiteral(R"((?:коллекци[яи]|сборник|антологи[яи]|саг[аеиы]|boxset|box[- ]set|collection|anthology|saga))") + NA;
const RE COLLECTION_STRONG = rx(COLLECTION_STRONG_P, true);
const RE COLLECTION_WEAK = rx(COLLECTION_WEAK_P, true);
const RE COLLECTION_WORDS = rx(COLLECTION_STRONG_P + QLatin1Char('|') + COLLECTION_WEAK_P, true);

const RE KIND_TRILOGY = rx(NB + QStringLiteral(R"((?:(?:кино)?трилоги[яи]|trilogy))") + NA, true);
const RE KIND_DILOGY = rx(NB + QStringLiteral(R"((?:(?:кино)?дилоги[яи]|duology|dilogy))") + NA, true);
const RE KIND_TETRALOGY = rx(NB + QStringLiteral(R"((?:(?:кино)?(?:квадр[ио]логи[яи]|тетралоги[яи])|quadrilogy|tetralogy))") + NA, true);
const RE KIND_COMPILATION = rx(NB + QStringLiteral("сборник") + NA, true);
const RE KIND_ANTHOLOGY = rx(NB + QStringLiteral(R"((?:антологи[яи]|anthology))") + NA, true);
const RE KIND_COLLECTION = rx(NB + QStringLiteral(R"((?:коллекци[яи]|collection|boxset|box[- ]set))") + NA, true);

const RE TRACK_PREFIX = rx(QStringLiteral(
    R"(^\s*(?:\[[^\]]*\]\s*|\([^\)]*\)\s*|(?:фильм|серия|часть|part|movie|vol|cd|диск)?\s*\d{1,3}[\s._-]*)+)"), true);
const RE FILM_COUNT_NOISE = rx(NB + QStringLiteral(R"(\d+\s*(?:фильм\p{L}*|сери\p{L}*|част\p{L}*))") + NA, true);

const RE NUM_NOISE = rx(QStringLiteral(
    R"((?:2160|1080|720|480|576)[pi]|[xh][ .]?26[45]|\d+(?:[.,]\d+)?\s?(?:fps|kbps|mbps|bit|gb|mb)|(?<!\d)(?:19|20)\d{2}(?!\d)|(?<!\d)[1-9]\.[01](?!\d))"), true);
const RE NUM = rx(QStringLiteral(R"((?<!\d)\d{1,3}(?!\d))"));
const RE SERIES_HINT = rx(QStringLiteral(
    R"((?<![\p{L}\p{N}])(?:сезон\p{L}*|season\p{L}*|серии|серия|series|episodes?|эпизод\p{L}*|s\d{1,2}|ova|ona)(?![\p{L}\p{N}]))"), true);
const RE EXTRAS = rx(QStringLiteral(
    R"((?:^|/)(?:extras?|bonus|featurettes?|behind[ ._-]?the[ ._-]?scenes|trailers?|доп[^/]*|бонус[^/]*|допы)(?:/|$))"), true);
const RE COLLECTION_BONUS_PATH = rx(QStringLiteral(
    R"((?:^|/)(?:extras?|bonus(?:es)?|featurettes?|behind[ ._-]?the[ ._-]?scenes|making[ ._-]?of|deleted[ ._-]?scenes?|alternate[ ._-]?endings?|gag[ ._-]?reel|bloopers?|outtakes?|trailers?|teasers?|interviews?|sample|доп[^/]*|бонус[^/]*|допы|трейлер[^/]*|тизер[^/]*|интервью|удаленн[^/]*сцен[^/]*|вырезанн[^/]*сцен[^/]*|как[ ._-]*снимали|о[ ._-]*фильме|неудачн[^/]*дубл[^/]*)(?:/|$))"), true);
const RE COLLECTION_BONUS_NAME = rx(NB + QStringLiteral(
    R"((?:extras?|bonus(?:es)?|featurettes?|behind[ ._-]?the[ ._-]?scenes|making[ ._-]?of|deleted[ ._-]?scenes?|alternate[ ._-]?endings?|gag[ ._-]?reel|bloopers?|outtakes?|trailers?|teasers?|interviews?|sample|бонус\p{L}*|доп(?:\.|олнительн\p{L}*)?[ ._-]*материал\p{L}*|допы|трейлер\p{L}*|тизер\p{L}*|интервью|удаленн\p{L}*[ ._-]*сцен\p{L}*|вырезанн\p{L}*[ ._-]*сцен\p{L}*|как[ ._-]*снимали|о[ ._-]*фильме|неудачн\p{L}*[ ._-]*дубл\p{L}*))") + NA, true);
const RE BLURAY_DIR = rx(QStringLiteral(R"((?:^|/)(?:BDMV|STREAM|VIDEO_TS)(?:/|$))"), true);

const RE EXT = rx(QStringLiteral(R"(\.(?!\d{4}$)[a-z0-9]{2,5}$)"), true);
const RE TAGS = rx(QStringLiteral(
    R"(\b(2160p|1080p|720p|480p|4k|8k|web[- ]?dl|web[- ]?rip|bluray|blu[- ]?ray|bdrip|bdremux|remux|hdr10?\+?|dv|dovi|hevc|h\.?265|x265|h\.?264|x264|aac|dts|ddp?5?\.?1|proper|repack|extended|limited|internal|amzn|nf|dsnp|hmax|yts|rarbg)\b.*$)"), true);

const RE SEASON_NOISE = rx(QStringLiteral(
    R"((?<![\p{L}\p{N}])(?:\d{1,2}(?:\s*[-–]\s*\d{1,2})?\s*(?:сезон\p{L}*|season\p{L}*)|(?:сезон\p{L}*|season\p{L}*|серии|серия|series|episodes?)\s*\d{1,3}(?:\s*[-–]\s*\d{1,3})?|s\d{1,2}(?:\s*[-–]?\s*[se]\d{1,3})?|complete|полный|полностью|(?:сезон\p{L}*|season\p{L}*|серии|episodes))(?![\p{L}\p{N}]))"), true);
const RE NON_WORD = rx(QStringLiteral(R"([^\p{L}\p{N}]+)"));

const RE YEAR_IN_NAME = rx(QStringLiteral(R"((?<!\d)(19\d{2}|20\d{2})(?!\d))"));
const RE YEAR_BRACKETED = rx(QStringLiteral(R"([(\[{](19\d{2}|20\d{2})[)\]}])"));
const RE SEASON_RANGE_REGEX = rx(QStringLiteral(
    R"((?:season|сезон)[s\p{L}]*[\s._-]*(\d{1,2})[\s._-]*[-–][\s._-]*(\d{1,2})|(\d{1,2})[\s._-]*[-–][\s._-]*(\d{1,2})[\s._-]*(?:season|сезон)[s\p{L}]*)"), true);
const RE PART_EXPLICIT = rx(NB + QStringLiteral(R"((?:часть|ч\.|фильм|film|part|pt\.?|глава|chapter)\s*(\d{1,2}|[ivx]{1,4}))") + NA, true);
const RE PART_ORDINAL = rx(NB + QStringLiteral(R"((\d{1,2})\s*[-–]?\s*(?:я|ая|ья|ей|й|ый|ой)?\s*(?:часть|фильм))") + NA, true);

const RE SUB_EXT = rx(QStringLiteral(R"(\.(srt|ass|ssa|vtt|sub)$)"), true);
const RE AUDIO_EXT = rx(QStringLiteral(R"(\.(mka|ac3|eac3|dts|aac|flac|mp3|m4a|opus|thd|wav)$)"), true);

constexpr int MAX_FILM_QUERIES = 6;

int latestYear() { return QDate::currentDate().year() + 2; }

// Release grammar shared with website/src/services/title-parser.js.
const RE TITLE_TECH = rx(QStringLiteral(R"re((?<![\p{L}\p{N}])(?:\d{3,5}\s*[x×]\s*\d{3,5}|\d{3,4}[piр]|[248][kк]|(?:\d{1,3}[.,]\d{1,3}|\d+)\s*(?:[km]bps|fps)|web[ ._-]?(?:dl(?:rip)?|rip)|blu[ ._-]?ray|uhd|dvd(?:[ ._-]?(?:rip|[59]))?|hd(?:tv(?:rip)?|rip)|(?:dcp|cam)[ ._-]?rip|sdr|bd[ ._-]?(?:rip|remux)|remux|[hx][ ._-]?26[45]|hevc|avc|av1|xvid|hdr(?:10\+?)?|dovi|dv|dolby[ ._-]+vision|dts(?:[ ._-]?hd)?|truehd|atmos|ddp?(?:[ ._-]?[257](?:\.1|[ ._-]1)?)?|aac|ac3|flac|\d+[ ._-]?bit|dub|mvo|dvo|lvo|avo|lostfilm|hdrezka|subs?|repack|amzn|nf|dsnp|hmax|yts|rarbg)(?![\p{L}\p{N}]))re"), true);
const QString RELEASE_LABEL_SEPARATOR = QStringLiteral(R"re([\s._,;+|()[\]{}–—-]+)re");
const QString RELEASE_DATE = QStringLiteral(R"re((?<![\p{L}\p{N}])((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2})|\s*г\.?)?(?:\s*[\])])?)re");
const RE OPEN_MATTE_TAIL = rx(QStringLiteral(R"re([\s._([–—-]+(?:custom[ ._-]+)?open[ ._-]+matte(?:[ ._-]+hybrid)?[\s._()[\]–—-]*$)re"), true);
const RE LEADING_BIT_TITLE = rx(QStringLiteral(R"re(^\d+[ ._-]?bit(?![\p{L}\p{N}]))re"), true);
const RE SLASH_YEAR_SEG = rx(QStringLiteral(R"re(^[\[(]?\s*((?:19|20)\d{2})(?:\s*[–—-]\s*((?:19|20)\d{2}))?\s*[\])]?$)re"), true);
const RE TITLE_EPISODE_PAIR = rx(QStringLiteral(R"re((?<![\p{L}\p{N}])[sс](\d{1,2})[ ._-]*e(\d{1,3})(?!\d)|(?<![\p{L}\p{N}])(\d{1,2})x(\d{2,3})(?![\p{L}\p{N}]))re"), true);
const RE TITLE_SEASON_MARK = rx(QStringLiteral(R"re((?<![\p{L}\p{N}])(?:[sс]|seasons?|сезоны?)[ ._:-]*(\d{1,2})(?![\p{L}\p{N}])(?:[ .]*[-–][ .]*[sс]?\d{1,2})?|(?<!\d)(\d{1,2})(?:\s*[-–]\s*\d{1,2})?[ ._-]*(?:й[ ._-]*)?(?:сезоны?|season)(?!\p{L}))re"), true);
const RE TITLE_EPISODE_MARK = rx(QStringLiteral(R"re((?<![\p{L}\p{N}])(?:e|episodes?|серия|серии|эпизоды?)[ ._:-]*(\d{1,3})(?![\p{L}\p{N}]))re"), true);
const RE TITLE_RUTOR_EP_PACK = rx(QStringLiteral(R"re([\[(]\s*(?:(\d{1,2})\s*[xх]\s*)?(\d{1,3})(?:\s*[-–]\s*(\d{1,3}))?(?:\s+сери[яий])?\s+из\s+(?:\d{1,3}|xx|\?+)\s*[\])])re"), true);
const RE TITLE_SPECIAL_MARK = rx(QStringLiteral(R"re((?<![\p{L}\p{N}])(?:specials?|спецвыпуск(?:и)?|ova|oad|ona)(?!\p{L})[ ._-]*(\d{1,3})?(?=\s*(?:[\[\])]|$)))re"), true);
const RE POST_YEAR_TAG = rx(QStringLiteral(R"re(^(.+?)([\[(](?:19|20)\d{2}(?:\s*[-–—]\s*(?:19|20)\d{2})?[\])]|(?<=[\s._])(?:19|20)\d{2})([\s._]+|-)([a-zA-Z]+)([\s._\[(-]*)$)re"), true);
const RE ROMAN_NUMERAL = rx(QStringLiteral(R"re(^(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$)re"));
const QString RELEASE_LABELS = QStringLiteral(R"re(ts(?:[ ._-]?rip)?|tc|hd[ ._-]?cam(?:[ ._-]?rip)?|hd[ ._-]?ts|telesync|telecine|multi(?:lang)?|nordic|truefrench|vff|vfq|vfi|vostfr|french|english|russian|german|spanish|italian|rus|eng|fre|fra|ger|deu|spa|ita|v[1-9]\d*|ai[ ._-]+upscal(?:e|ed)|upscal(?:e|ed)[ ._-]+ai|lic|local|d|cc|jaskier|red[ ._-]+head[ ._-]+sound|\d{1,3}(?:st|nd|rd|th)[ ._-]+anniversary|criterion[ ._-]+collection|(?:uk[ ._-]+)?mubi|kino[ ._-]+lorber|arrow[ ._-]+films|shout[ ._-]+factory|(?:custom[ ._-]+)?open[ ._-]+matte|hybrid|imax(?:[ ._-]+edition)?)re");
const RE TITLE_EDITION = rx(QStringLiteral(R"re((?<![\p{L}\p{N}])(?:(?:the[ ._-]+)?(?:director(?:['’]?s)?[ ._-]+cut|final[ ._-]+cut|assembly[ ._-]+cut|ultimate[ ._-]+cut)|redux|режисс[её]рская[ ._-]+версия|авторская[ ._-]+версия|(?:the[ ._-]+)?(?:extended(?:[ ._-]+(?:cut|edition))?|special[ ._-]+edition|collector(?:['’]?s)?[ ._-]+(?:cut|edition))|расширенная[ ._-]+версия|полная[ ._-]+версия|(?:the[ ._-]+)?theatrical(?:[ ._-]+(?:cut|edition))?|театральная[ ._-]+версия|unrated|uncut[ ._-]+(?:cut|edition|version)|(?<=[\s._(\[-])uncut|без[ ._-]+цензуры|remaster(?:ed)?)(?![\p{L}\p{N}]))re"), true);
const RE DATED_SCENE = rx(QStringLiteral(R"re(((?<![\p{L}\p{N}])(?:19|20)\d{2}[\s._()[\]{}–—-]+)(?:proper|repack|limited|internal|imax|open[ ._-]+matte|hybrid|3d|(?:half[ ._-]?)?(?:h?sbs|h?ou|tab)|(?:dcp|tv|sat|dvd|hd[ ._-]?dvd|br|web)[ ._-]?rip|dc|itunes|лицензи\p{L}*|дубляж\p{L}*|многоголос\p{L}*|одноголос\p{L}*|авторск\p{L}*|перевод\p{L}*|озвуч\p{L}*|закадр\p{L}*|профессиональн\p{L}*|любительск\p{L}*|субтитр\p{L}*|оригинальн\p{L}*|полный[ ._-]+дубляж|чистый[ ._-]+звук|от[ ._-]+\p{L}+|kinozal(?:\.tv)?|rutor|nnmclub)(?![\p{L}\p{N}]).*$)re"), true);
const RE TITLE_YEAR = rx(QStringLiteral(R"re([\[(]\s*((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2})|\s*г\.?)?\s*[\])]|(?<![\p{L}\p{N}])((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2})|\s*г\.?)?(?![\p{L}\p{N}]))re"), true);
const RE LEADING_GROUPS = rx(QStringLiteral(R"re(^(?:\[[^\]]+\][ ._-]*)+)re"));
const RE GROUP_TOKEN = rx(QStringLiteral(R"re(\[([^\]]+)\])re"));
const RE STARTING_YEAR = rx(QStringLiteral(R"re(^[\[(]?\s*(?:19|20)\d{2}(?![\p{L}\p{N}]))re"));
const RE TECH_PREFIX_END = rx(QStringLiteral(R"re((?:\s*\|+\s*|(?<![\p{L}\p{N}])\d+\s*[xх]\s*)$)re"));
const RE WORD_CHAR = rx(QStringLiteral(R"re([\p{L}\p{N}])re"));
const RE RELEASE_SLASH = rx(QStringLiteral(R"re(\s+/\s+)re"));
const RE YEAR_END_PUNCT = rx(QStringLiteral(R"re(^[\s._,;:\[\](){}–—-]*$)re"));
const RE YEAR_COLON = rx(QStringLiteral(R"re(:\s*[\[(]?\s*$)re"));
const RE TITLE_METADATA = rx(QStringLiteral(R"re(\s*\[\s*((?:19|20)\d{2})(?=[,;–—-])[^\]]*\])re"));
const RE TITLE_CREDITS = rx(QStringLiteral(R"re(\s*\((?:[^()]|\([^()]*\))*\)\s*$)re"));
const RE DASH_TITLES = rx(QStringLiteral(R"re(^([^\d]+?)\s+[–—-]\s+([^\d]+?)$)re"));
const RE CYRILLIC = rx(QStringLiteral(R"re(\p{Cyrillic})re"));
const RE LATIN = rx(QStringLiteral(R"re(\p{Latin})re"));
const RE MIXED_TITLES = rx(QStringLiteral(R"re(^([^\p{Latin}:]*\p{Cyrillic}(?:\s+\d+)?)\s+([A-Za-z][^\p{Cyrillic}]*)$)re"));
const RE DOT_BILINGUAL = rx(QStringLiteral(R"re(\p{Cyrillic}\.(?:\d+\.)?[A-Za-z])re"));
const RE RELEASE_GROUP_CODE = rx(QStringLiteral(R"re(^[A-Z]{2,5}$)re"));
const RE RELEASE_GROUP_LONG_CODE = rx(QStringLiteral(R"re(^[A-Z]{2,12}$)re"));
const RE RELEASE_GROUP_CAMEL = rx(QStringLiteral(R"re(^(?=.{4,20}$)[A-Z][a-z]+(?:[A-Z][a-z]+)+$)re"));
const RE RELEASE_GROUP_TITLE_WORD = rx(QStringLiteral(R"re(^(?:part|vol|volume|book|chapter|episode|season|final|live)$)re"), true);
const RE YEAR_DASH_BEFORE = rx(QStringLiteral(R"re(\s+[–—-]\s*$)re"));
const RE YEAR_DASH_AFTER = rx(QStringLiteral(R"re(^\s*[–—-]\s+)re"));
const RE RELEASE_CREDIT = rx(QStringLiteral(R"re(^\s*[\[(]\s*(?:от\s|by\s|перевод|озвуч|закадр|дубляж|лицензи|многоголос|одноголос|авторск|профессиональн|любительск|субтитр|itunes|kinozal|rutor|nnmclub)[^\])]*[\])]\s*$)re"), true);


const RE TECH_ONLY = rx(QStringLiteral("^(?:") + TITLE_TECH.pattern() + QStringLiteral("(?:")
    + RELEASE_LABEL_SEPARATOR + QStringLiteral(")?)+$"), true);
const RE POST_TECH_DATE = rx(QStringLiteral("^(?:") + TITLE_TECH.pattern() + RELEASE_LABEL_SEPARATOR
    + QStringLiteral(")+(") + RELEASE_DATE + QStringLiteral(")(?=") + RELEASE_LABEL_SEPARATOR + QStringLiteral("|$)"), true);
const RE RELEASE_YEAR_AT_END = rx(RELEASE_DATE + QStringLiteral(R"re([\s._()\[\]{}–—-]*$)re"), true);
const RE DATED_PAREN_TITLE = rx(QStringLiteral(R"re(^([^()\[\]]+)\(\s*((?:19|20)\d{2})\.\s*([^()\[\]]+)\))re"));
const RE PAREN_TITLE = rx(QStringLiteral(R"re(^([^()]+?)\s*\(\s*([^()]+?)\s*\)\s*$)re"));
const RE EMPTY_GROUP_TAIL = rx(QStringLiteral(R"re((?:\s*(?:\[\s*\]|\(\s*\)|\[|\())+\s*$)re"));
const RE DASH_EPISODE = rx(QStringLiteral(R"re(\s(?:~\s*\d{1,3}|[-–]\s*(?:0\d|\d{2,3}|\d(?=v\d|\s*[-–~]\s*\d{1,3})))(?:v\d)?(?=[\s\[\]()_-]|$))re"), true);
const RE DATED_RELEASE_LABEL_TAIL = rx(QLatin1Char('(') + RELEASE_DATE + QStringLiteral(")(?:")
    + RELEASE_LABEL_SEPARATOR + QStringLiteral("(?:") + RELEASE_LABELS + QStringLiteral("))+(?:")
    + RELEASE_LABEL_SEPARATOR + QStringLiteral(")?$"), true);

struct ReleaseName {
    QString title;
    std::optional<int> year;
    QStringList aliases;
};

std::optional<int> validReleaseYear(const QString &start, const QString &end = {}) {
    const int first = start.toInt();
    const int last = end.isEmpty() ? first : end.toInt();
    if (first < 1900 || first > last || last > latestYear()) return std::nullopt;
    return first;
}

QString stripLeadingGroups(const QString &name) {
    const auto groups = LEADING_GROUPS.match(name);
    if (!groups.hasMatch()) return name;
    const QString rest = name.mid(groups.capturedEnd());
    if (!rest.isEmpty() && !contains(STARTING_YEAR, rest) && !contains(TECH_ONLY, rest)) return rest;
    qsizetype start = 0;
    auto tokens = GROUP_TOKEN.globalMatch(groups.captured());
    while (tokens.hasNext()) {
        const auto token = tokens.next();
        if (!contains(SLASH_YEAR_SEG, token.captured()) && TITLE_TECH.match(token.captured(1)).capturedStart() != 0)
            start = token.capturedStart();
    }
    return name.mid(start);
}

QString stripReleaseLabels(const QString &segment, bool afterSlash) {
    const auto suffix = DATED_RELEASE_LABEL_TAIL.match(segment);
    if (!suffix.hasMatch()) return segment;
    const QString prefix = segment.left(suffix.capturedStart());
    if (!validReleaseYear(suffix.captured(2), suffix.captured(3)) || contains(YEAR_COLON, prefix)
        || (!afterSlash && !contains(WORD_CHAR, prefix))) return segment;
    return prefix + suffix.captured(1);
}

QString stripUnknownReleaseGroup(const QString &segment, bool hasTech) {
    const auto match = POST_YEAR_TAG.match(segment);
    if (!match.hasMatch()) return segment;
    const QString prefix = match.captured(1), date = match.captured(2), separator = match.captured(3);
    const QString label = match.captured(4), tail = match.captured(5);
    const bool bracketed = date.startsWith(QLatin1Char('(')) || date.startsWith(QLatin1Char('['));
    const auto year = SLASH_YEAR_SEG.match(date);
    if (!validReleaseYear(year.captured(1), year.captured(2)) || !contains(WORD_CHAR, prefix)
        || (!bracketed && (contains(YEAR_COLON, prefix) || contains(YEAR_BRACKETED, prefix)))
        || (separator == QLatin1Char('-') && !bracketed && !prefix.endsWith(QLatin1Char('.')) && !prefix.endsWith(QLatin1Char('_')))
        || (!hasTech && (bracketed || std::any_of(tail.cbegin(), tail.cend(), [](QChar c) {
            return !c.isSpace() && c != QLatin1Char('.') && c != QLatin1Char('_');
        })))
        || contains(ROMAN_NUMERAL, label) || contains(TITLE_SPECIAL_MARK, label)
        || contains(COLLECTION_WORDS, label) || contains(RELEASE_GROUP_TITLE_WORD, label)) return segment;
    return (contains(RELEASE_GROUP_CODE, label) || (hasTech && contains(RELEASE_GROUP_LONG_CODE, label))
        || contains(RELEASE_GROUP_CAMEL, label)) ? prefix + date : segment;
}

ReleaseName releaseAliases(const QString &title, std::optional<int> year, const QString &sceneName, bool datedSceneLabels) {
    const QStringList slash = title.split(QLatin1Char('/'));
    QString ru, en;
    for (const QString &part : slash) {
        if (ru.isEmpty() && contains(CYRILLIC, part)) ru = part.trimmed();
        if (en.isEmpty() && contains(LATIN, part) && !contains(CYRILLIC, part)) en = part.trimmed();
    }
    if (slash.size() > 1 && !ru.isEmpty() && !en.isEmpty()) return {ru, year, {en, ru}};
    if (const auto dash = DASH_TITLES.match(title); dash.hasMatch()) {
        QString cyr, lat;
        for (const QString &part : {dash.captured(1).trimmed(), dash.captured(2).trimmed()}) {
            if (contains(SPACES, part)) continue;
            if (contains(CYRILLIC, part) && !contains(LATIN, part)) cyr = part;
            if (contains(LATIN, part) && !contains(CYRILLIC, part)) lat = part;
        }
        if (!cyr.isEmpty() && lat.size() >= 2 && !contains(ROMAN_NUMERAL, lat)) return {cyr, year, {lat, cyr, title}};
    }
    if (const auto mixed = MIXED_TITLES.match(title); mixed.hasMatch()) {
        const QString localized = mixed.captured(1), original = mixed.captured(2);
        if (original.contains(QLatin1Char(' '))) return {localized, year, {original, localized, title}};
        if (datedSceneLabels && localized.contains(QLatin1Char(' ')) && original.size() >= 5
            && contains(DOT_BILINGUAL, sceneName) && !contains(ROMAN_NUMERAL, original))
            return {title, year, {title, original, localized}};
    }
    return {title, year, {}};
}

std::optional<int> matchedTitleYear(const QRegularExpressionMatch &date) {
    return validReleaseYear(ifBlank(date.captured(1), date.captured(3)), ifBlank(date.captured(2), date.captured(4)));
}

bool alternateScripts(const QString &left, const QString &right) {
    const bool leftCyr = contains(CYRILLIC, left), rightCyr = contains(CYRILLIC, right);
    return (leftCyr && !rightCyr && contains(LATIN, right)) || (rightCyr && !leftCyr && contains(LATIN, left));
}

ReleaseName parseReleaseName(const QString &value) {
    const QString sceneName = replaced(ifBlank(value, QStringLiteral("Untitled")).normalized(QString::NormalizationForm_KC),
                                      VIDEO_EXT, QString()).trimmed();
    QString name = stripLeadingGroups(sceneName);
    const auto metadata = TITLE_METADATA.match(name);
    const auto metadataYear = validReleaseYear(metadata.captured(1));
    if (metadata.hasMatch()) {
        name.truncate(metadata.capturedStart());
        name = name.trimmed();
        const auto credits = TITLE_CREDITS.match(name);
        const QString group = credits.captured().trimmed();
        if (credits.hasMatch() && !contains(SLASH_YEAR_SEG, group) && !contains(TITLE_SEASON_MARK, group)
            && !contains(TITLE_EPISODE_PAIR, group) && !contains(TITLE_EPISODE_MARK, group)
            && !contains(TITLE_SPECIAL_MARK, group)) name.truncate(credits.capturedStart());
    }

    QStringList segments;
    bool datedSceneLabels = false;
    bool afterSlash = false;
    for (const QString &segment : name.split(RELEASE_SLASH)) {
        const auto techStart = LEADING_BIT_TITLE.match(segment).captured().size();
        const auto tech = TITLE_TECH.match(segment, techStart).capturedStart();
        if (afterSlash && tech == 0 && segment.contains(QLatin1Char('|'))) break;
        const bool hasTech = tech > 0 && contains(WORD_CHAR, segment.left(tech));
        const QString tail = hasTech ? segment.mid(tech) : QString();
        QString title = hasTech ? replaced(segment.left(tech), TECH_PREFIX_END, QString()) : segment;
        if (hasTech) {
            const QString date = POST_TECH_DATE.match(tail).captured(1);
            if (!date.isEmpty() && (contains(TITLE_SEASON_MARK, title) || contains(TITLE_EPISODE_PAIR, title))
                && !contains(RELEASE_YEAR_AT_END, title)) title += QLatin1Char(' ') + date;
            title = ifBlank(replaced(title, OPEN_MATTE_TAIL, QString()), title);
        }
        // Keep leading delimiters for date and title boundaries, dropping only right whitespace.
        while (!title.isEmpty() && title.back().isSpace()) title.chop(1);
        const QString withoutLabels = stripReleaseLabels(title, afterSlash);
        datedSceneLabels = datedSceneLabels || (hasTech && withoutLabels != title);
        title = stripUnknownReleaseGroup(withoutLabels, hasTech);
        title = stripReleaseLabels(replaced(replaced(title, TITLE_EDITION, QStringLiteral(" ")),
                                           DATED_SCENE, QStringLiteral("\\1")).trimmed(), afterSlash);
        if (!title.isEmpty()) segments << title;
        if (tail.contains(QLatin1Char('|'))) break;
        afterSlash = true;
    }

    std::optional<int> slashYear, releaseYear, seasonYear;
    for (qsizetype i = 0; i < segments.size(); ++i) {
        const auto date = SLASH_YEAR_SEG.match(segments[i]);
        if (!date.hasMatch()) continue;
        if (i > 0) {
            slashYear = validReleaseYear(date.captured(1), date.captured(2));
            segments = segments.mid(0, i);
        }
        break;
    }
    QStringList titles;
    for (const QString &segment : segments) {
        QString title = replaced(segment, TITLE_RUTOR_EP_PACK, QStringLiteral(" "));
        auto marker = TITLE_EPISODE_MARK.match(title);
        if (!marker.hasMatch() && !metadataYear) {
            const auto dash = DASH_EPISODE.match(title);
            if (dash.hasMatch() && !contains(STARTING_YEAR, title.mid(dash.capturedEnd()))) marker = dash;
        }
        for (const RE *pattern : {&TITLE_EPISODE_PAIR, &TITLE_SEASON_MARK, &TITLE_EPISODE_MARK, &TITLE_SPECIAL_MARK}) {
            const auto candidate = pattern->match(title);
            if (candidate.hasMatch() && (!marker.hasMatch() || candidate.capturedStart() < marker.capturedStart()))
                marker = candidate;
        }
        if (marker.hasMatch()) {
            const QString tail = title.mid(marker.capturedEnd());
            auto dates = TITLE_YEAR.globalMatch(tail);
            while (dates.hasNext()) {
                const auto date = dates.next();
                if (date.captured(1).isEmpty() && !contains(YEAR_END_PUNCT, tail.mid(date.capturedEnd()))) continue;
                if (const auto year = matchedTitleYear(date)) seasonYear = year;
                break;
            }
            title.truncate(marker.capturedStart());
        }
        const auto parenDate = DATED_PAREN_TITLE.match(title);
        if (parenDate.hasMatch() && alternateScripts(parenDate.captured(1), parenDate.captured(3))) {
            if (const auto year = validReleaseYear(parenDate.captured(2))) {
                releaseYear = year;
                title = parenDate.captured(1) + QLatin1Char('(') + parenDate.captured(3) + QLatin1Char(')')
                    + title.mid(parenDate.capturedEnd());
            }
        }
        // Confirm the date by its position, so a four-digit title number can stay before it.
        QRegularExpressionMatch plain, bracketed;
        auto dates = TITLE_YEAR.globalMatch(title);
        while (dates.hasNext()) {
            const auto candidate = dates.next();
            const QString before = title.left(candidate.capturedStart()), after = title.mid(candidate.capturedEnd());
            if (!contains(WORD_CHAR, before) || !matchedTitleYear(candidate)) continue;
            if (!candidate.captured(1).isEmpty()) bracketed = candidate;
            else if (!candidate.captured(4).isEmpty() || contains(YEAR_END_PUNCT, after)
                     || (contains(YEAR_DASH_BEFORE, before) && contains(YEAR_DASH_AFTER, after))) plain = candidate;
        }
        const auto date = bracketed.hasMatch() ? bracketed : plain;
        if (date.hasMatch()) {
            releaseYear = matchedTitleYear(date);
            const QString before = title.left(date.capturedStart()), after = title.mid(date.capturedEnd());
            title = contains(YEAR_DASH_BEFORE, before) && contains(YEAR_DASH_AFTER, after)
                ? replaced(before, YEAR_DASH_BEFORE, QStringLiteral(" - ")) + replaced(after, YEAR_DASH_AFTER, QString())
                : before + QLatin1Char(' ') + after;
        }
        const auto credits = TITLE_CREDITS.match(title);
        if (contains(RELEASE_CREDIT, credits.captured())) title.truncate(credits.capturedStart());
        title = replaced(title, EMPTY_GROUP_TAIL, QString());
        const auto aliases = PAREN_TITLE.match(title.trimmed());
        if (aliases.hasMatch()) {
            const QString outer = aliases.captured(1), inner = aliases.captured(2);
            if (alternateScripts(outer, inner) && !(contains(LATIN, outer) && contains(LATIN, inner)))
                title = outer + QStringLiteral(" / ") + inner;
        }
        title = replaced(replaced(replaced(replaced(title, DOTS, QStringLiteral(" ")), BRACKETS, QStringLiteral(" ")),
                                  BARE_EDGE_PUNCT, QString()), SPACES, QStringLiteral(" ")).trimmed();
        if (!title.isEmpty()) titles << title;
    }
    const QString clean = ifBlank(titles.join(QStringLiteral(" / ")),
        ifBlank(replaced(replaced(sceneName, DOTS, QStringLiteral(" ")), BRACKETS, QStringLiteral(" ")).trimmed(),
                QStringLiteral("Untitled")));
    const auto year = metadataYear ? metadataYear : slashYear ? slashYear : releaseYear ? releaseYear : seasonYear;
    return releaseAliases(clean, year, sceneName, datedSceneLabels);
}

/// Естественный порядок: «Episode 2» раньше «Episode 10» (как localeCompare с numeric: true).
int naturalCompare(const QString &a, const QString &b) {
    auto tokens = [](const QString &s) {
        QStringList out;
        auto it = NAT_TOKEN.globalMatch(s.toLower());
        while (it.hasNext()) out << it.next().captured(0);
        return out;
    };
    const QStringList ra = tokens(a), rb = tokens(b);
    for (qsizetype i = 0; i < std::min(ra.size(), rb.size()); ++i) {
        const QString &x = ra[i], &y = rb[i];
        int c;
        if (x[0].isDigit() && y[0].isDigit()) {
            QString nx = x, ny = y;
            while (nx.startsWith(QLatin1Char('0'))) nx.remove(0, 1);
            while (ny.startsWith(QLatin1Char('0'))) ny.remove(0, 1);
            c = nx.size() != ny.size() ? int(nx.size() - ny.size()) : nx.compare(ny);
        } else {
            c = x.compare(y);
        }
        if (c != 0) return c;
    }
    return int(ra.size() - rb.size());
}

QList<MFile> sortedByName(QList<MFile> files) {
    std::stable_sort(files.begin(), files.end(), [](const MFile &a, const MFile &b) { return naturalCompare(basename(a.path), basename(b.path)) < 0; });
    return files;
}

std::optional<int> seasonOf(const QString &path) {
    const QString p = QString(path).replace(QLatin1Char('\\'), QLatin1Char('/'));
    auto m = DIR_SEASON.match(p);
    if (!m.hasMatch()) m = DIR_S.match(p);
    if (!m.hasMatch()) return std::nullopt;
    return m.captured(1).toInt();
}

std::optional<std::pair<int, int>> parseEpisode(const QString &path, int defaultSeason = 1) {
    const QString p = QString(path).replace(QLatin1Char('\\'), QLatin1Char('/'));
    const QString name = substringAfterLast(p, QLatin1Char('/'));
    std::optional<int> folderSeason;
    {
        auto m = ANY_SEASON.match(p);
        if (!m.hasMatch()) m = DIR_S.match(p);
        if (m.hasMatch()) folderSeason = m.captured(1).toInt();
    }
    auto m = SXXEYY.match(name);
    if (!m.hasMatch()) m = SXXEYY.match(p);
    if (m.hasMatch()) return std::pair{m.captured(1).toInt(), m.captured(2).toInt()};
    m = NXNN.match(name);
    if (m.hasMatch()) return std::pair{m.captured(1).toInt(), m.captured(2).toInt()};
    m = EP_WORD.match(name);
    if (m.hasMatch()) return std::pair{folderSeason.value_or(defaultSeason), m.captured(1).toInt()};
    if (folderSeason) {
        m = LEAD_NUM.match(name);
        if (m.hasMatch()) return std::pair{*folderSeason, m.captured(1).toInt()};
    }
    return std::nullopt;
}

QList<MFile> videosOf(const Magnet &m) {
    QList<MFile> out;
    for (const MFile &f : m.files)
        if (!f.isFolder && contains(VIDEO_EXT, f.path) && !contains(SAMPLE, f.path)) out << f;
    return out;
}

QList<MFile> withoutExtras(const QList<MFile> &vids) {
    QList<MFile> out;
    for (const MFile &f : vids)
        if (!contains(EXTRAS, f.path)) out << f;
    return out;
}

bool anyBluray(const QList<MFile> &vids) {
    return std::any_of(vids.begin(), vids.end(), [](const MFile &f) { return contains(BLURAY_DIR, f.path); });
}

/// У каждого файла в имени или родительской папке есть год, и годы разные: фильмы франшизы, не серии.
bool filmsByYear(const QList<MFile> &files) {
    QSet<QString> years;
    for (const MFile &f : files) {
        const QStringList parts = QString(f.path).replace(QLatin1Char('\\'), QLatin1Char('/')).split(QLatin1Char('/'), Qt::SkipEmptyParts);
        QString found;
        const qsizetype start = std::max<qsizetype>(0, parts.size() - 2);
        for (qsizetype i = parts.size() - 1; i >= start; --i) {
            const auto m = YEAR_IN_NAME.match(parts[i]);
            if (m.hasMatch()) { found = m.captured(0); break; }
        }
        if (found.isEmpty()) return false;
        years.insert(found);
    }
    return years.size() >= 2;
}

bool namedCollection(const Magnet &m, const QList<MFile> &files) {
    return !contains(SERIES_HINT, m.name) &&
           (contains(COLLECTION_STRONG, m.name) || (contains(COLLECTION_WEAK, m.name) && filmsByYear(files)));
}

std::optional<QString> firstTitle(const Playable &p) {
    if (p.seasons.isEmpty() || p.seasons.first().items.isEmpty()) return std::nullopt;
    return p.seasons.first().items.first().title;
}

/// Файлы, отличающиеся одним числом («Show - 01», «Show - 02»…) — серии, если раздача так говорит или похожа на сезон.
std::optional<Playable> numberedEpisodesOf(const Magnet &m, const QList<MFile> &vids, int season) {
    if (vids.size() < 2 || anyBluray(vids)) return std::nullopt;
    const QList<MFile> main = withoutExtras(vids);
    if (main.size() < 2) return std::nullopt;
    if (namedCollection(m, main)) return std::nullopt;
    struct Parsed {
        QString base;
        QList<QRegularExpressionMatch> nums;
    };
    QList<Parsed> parsed;
    qsizetype slotCount = LLONG_MAX;
    for (const MFile &f : main) {
        QString base = basename(f.path).replace(EXT, QString()).replace(DOTS, QStringLiteral(" ")).replace(NUM_NOISE, QStringLiteral(" "));
        Parsed p{base, {}};
        auto it = NUM.globalMatch(base);
        while (it.hasNext()) p.nums << it.next();
        slotCount = std::min(slotCount, p.nums.size());
        parsed << p;
    }
    for (qsizetype slot = 0; slot < slotCount; ++slot) {
        QList<int> nums;
        QSet<int> uniq;
        QSet<QString> templates;
        for (const Parsed &p : parsed) {
            const auto &mm = p.nums[slot];
            nums << mm.captured(0).toInt();
            uniq.insert(nums.last());
            templates.insert(QString(p.base).replace(mm.capturedStart(0), mm.capturedLength(0), QStringLiteral("#")));
        }
        if (uniq.size() != nums.size()) continue;
        if (templates.size() != 1) continue;
        QList<int> sorted = nums;
        std::sort(sorted.begin(), sorted.end());
        bool consecutive = true;
        for (qsizetype i = 1; i < sorted.size(); ++i)
            if (sorted[i] - sorted[i - 1] != 1) consecutive = false;
        qint64 mx = 0, mn = LLONG_MAX;
        for (const MFile &f : main) { mx = std::max(mx, f.size); mn = std::min(mn, f.size); }
        const bool similar = mx <= mn * 2;
        const bool looksLikeSeason = main.size() >= 5 && consecutive && similar;
        if (!contains(SERIES_HINT, m.name) && !looksLikeSeason) continue;
        QList<Episode> eps;
        for (qsizetype i = 0; i < main.size(); ++i) eps << Episode{season, nums[i], main[i], std::nullopt};
        std::stable_sort(eps.begin(), eps.end(), [](const Episode &a, const Episode &b) { return a.episode < b.episode; });
        return Playable::series({Season{season, eps}});
    }
    return std::nullopt;
}

/// Несколько полнометражных файлов (каждый не меньше 1/4 самого большого и 300 МБ) вне папок Blu-ray/DVD.
std::optional<Playable> collectionOf(const QList<MFile> &vids) {
    if (vids.size() < 2 || anyBluray(vids)) return std::nullopt;
    const QList<MFile> main = withoutExtras(vids);
    if (main.isEmpty()) return std::nullopt;
    qint64 largest = 0;
    for (const MFile &f : main) largest = std::max(largest, f.size);
    QList<MFile> films;
    for (const MFile &f : main)
        if (f.size >= 300LL * 1024 * 1024 && f.size >= largest / 4) films << f;
    if (films.size() < 2) return std::nullopt;
    QList<Episode> items;
    const QList<MFile> sorted = sortedByName(films);
    for (qsizetype i = 0; i < sorted.size(); ++i) {
        const QString title = sorted[i].meta.authoritative() && !sorted[i].meta.title.isEmpty()
            ? sorted[i].meta.title
            : ifBlank(cleanTitle(basename(sorted[i].path)), QStringLiteral("Фильм %1").arg(i + 1));
        items << Episode{1, int(i + 1), sorted[i], title};
    }
    return Playable::series({Season{1, items}});
}

Playable playableByFiles(const Magnet &m) {
    const QList<MFile> vids = videosOf(m);
    // Сначала папки: многие раздачи называют серии без SxxEyy.
    std::map<int, QList<MFile>> bySeason;
    for (const MFile &f : vids)
        if (const auto s = seasonOf(f.path)) bySeason[*s] << f;
    if (bySeason.size() >= 2 || (bySeason.size() == 1 && vids.size() > 1)) {
        QList<Season> seasons;
        for (const auto &[s, files] : bySeason) {
            QList<Episode> eps;
            const QList<MFile> sorted = sortedByName(files);
            for (qsizetype i = 0; i < sorted.size(); ++i) eps << Episode{s, int(i + 1), sorted[i], std::nullopt};
            seasons << Season{s, eps};
        }
        return Playable::series(seasons);
    }
    // Файлы без своей отметки сезона получают сезон из названия раздачи
    const int named = nameSeason(m.name).value_or(1);
    QList<Episode> eps;
    for (const MFile &f : vids)
        if (const auto se = parseEpisode(f.path, named)) eps << Episode{se->first, se->second, f, std::nullopt};
    if (eps.size() >= 2) {
        std::map<int, QList<Episode>> groups;
        for (const Episode &e : eps) groups[e.season] << e;
        QList<Season> seasons;
        for (auto &[s, items] : groups) {
            std::stable_sort(items.begin(), items.end(), [](const Episode &a, const Episode &b) {
                return a.episode != b.episode ? a.episode < b.episode : a.file.path < b.file.path;
            });
            seasons << Season{s, items};
        }
        return Playable::series(seasons);
    }
    if (auto p = numberedEpisodesOf(m, vids, named)) return *p;
    if (auto p = collectionOf(vids)) return *p;
    if (auto v = mainVideo(m)) return Playable::movie(*v);
    return Playable::none();
}

QStringList collectionBases(const QString &baseTitle) {
    QStringList out;
    for (const QString &part : replaced(baseTitle, COLLECTION_WORDS, QStringLiteral(" ")).split(QLatin1Char('/'))) {
        QString s = substringBefore(cleanTitle(part), QLatin1Char(':'));
        s = replaced(replaced(s, FILM_COUNT_NOISE, QString()), SPACES, QStringLiteral(" ")).trimmed();
        if (!isBlank(s)) out << s;
    }
    return out;
}

QString collectionBase(const QString &baseTitle) {
    const QStringList b = collectionBases(baseTitle);
    return b.isEmpty() ? QString() : b.first();
}

QString fileRawName(const MFile &file) { return ifBlank(file.name, substringAfterLast(file.path, QLatin1Char('/'))); }

/// Что ищет поиск медиатеки: название раздачи, файлы и, если принято, название ИИ и оригинальное.
QString searchTextOf(const Magnet &m) {
    QStringList paths;
    for (const MFile &f : m.files) paths << f.path;
    QString s = m.name + QLatin1Char('\n') + paths.join(QLatin1Char('\n'));
    if (!m.meta.title.isEmpty()) s += QLatin1Char('\n') + m.meta.title + QLatin1Char('\n') + m.meta.original;
    if (!m.meta.titleRu.isEmpty()) s += QLatin1Char('\n') + m.meta.titleRu;
    if (const AiTitle *ai = m.acceptedAi()) s += QLatin1Char('\n') + ai->base + QLatin1Char('\n') + ai->original.value_or(QString());
    return s.toLower();
}

QString titleOf(const Magnet &m) {
    if (!m.meta.title.isEmpty()) return m.meta.title;
    if (const AiTitle *ai = m.acceptedAi()) return ai->base;
    return cleanTitle(m.name);
}

QStringList posterQueriesOf(const Magnet &m, const QString &base, const Playable &playable) {
    if (!m.meta.posterQueries.isEmpty()) return m.meta.posterQueries;
    const AiTitle *ai = m.acceptedAi();
    const auto aiQuery = ai ? ai->posterQuery() : std::nullopt;
    if (ai && ai->kind == QStringLiteral("movie") && ai->year) {
        const QString localized = QStringLiteral("%1 (%2)").arg(base).arg(*ai->year);
        if (aiQuery && *aiQuery != localized) return {*aiQuery, localized};
        return {localized};
    }
    const auto main = mainVideo(m);
    const QString mainName = main ? fileRawName(*main) : QString();
    std::optional<int> year = aiQuery ? std::nullopt : m.meta.year;
    if (!year && (!ai || !ai->year) && playable.isMovie() && !isBlank(base)) {
        year = extractYear(m.name);
        if (!year) year = extractYear(mainName);
    }
    QStringList out;
    if (year) out << QStringLiteral("%1 (%2)").arg(aiQuery.value_or(base)).arg(*year);
    else if (aiQuery) out << *aiQuery;
    out << base;
    if (year && aiQuery) out << *aiQuery;
    if (main) out << cleanTitle(mainName);
    if (m.meta.title.isEmpty() && !ai) out << parseReleaseName(m.name).aliases;
    out.removeDuplicates();
    return out;
}

QString episodesRu(int n) { return QString::number(n) + QLatin1Char(' ') + pluralRu(n, QStringLiteral("серия"), QStringLiteral("серии"), QStringLiteral("серий")); }

std::optional<int> parseRoman(const QString &s) {
    static const QStringList romans{QStringLiteral("I"), QStringLiteral("II"), QStringLiteral("III"), QStringLiteral("IV"), QStringLiteral("V"),
                                    QStringLiteral("VI"), QStringLiteral("VII"), QStringLiteral("VIII"), QStringLiteral("IX"), QStringLiteral("X")};
    const auto i = romans.indexOf(s.toUpper());
    return i < 0 ? std::nullopt : std::optional<int>(int(i + 1));
}

std::optional<int> numberOrRoman(const QString &raw) {
    bool ok = false;
    const int n = raw.toInt(&ok);
    return ok ? std::optional<int>(n) : parseRoman(raw);
}

/// По чему версии сортируются и делятся на разделы: считается один раз на версию.
struct VersionKey {
    LibraryItem item;
    std::optional<std::pair<int, int>> seasons;
    std::optional<int> part;
    std::optional<int> year;
    int quality;
    explicit VersionKey(const LibraryItem &i)
        : item(i),
          seasons(i.cachedVersionKey.valid ? i.cachedVersionKey.seasons : itemSeasons(i)),
          part(i.cachedVersionKey.valid ? i.cachedVersionKey.part : itemPart(i)),
          year(i.cachedVersionKey.valid ? i.cachedVersionKey.year : releaseYear(i)),
          quality(i.cachedVersionKey.valid ? i.cachedVersionKey.quality : smartQualityScore(i.m.name)) {}
};

/// Сезоны по порядку (спецвыпуски после, потом без сезона), часть, год, лучшее качество, больший размер. Порядок полный.
bool versionLess(const VersionKey &a, const VersionKey &b) {
    auto k1 = [](const VersionKey &k) -> qint64 { return k.seasons ? (k.seasons->first == 0 ? INT_MAX - 1 : k.seasons->first) : INT_MAX; };
    auto k2 = [](const VersionKey &k) -> qint64 { return k.seasons ? k.seasons->second - k.seasons->first : 0; };
    auto k3 = [](const VersionKey &k) -> qint64 { return k.part.value_or(INT_MAX); };
    auto k4 = [](const VersionKey &k) -> qint64 { return k.year.value_or(INT_MAX); };
    for (auto key : {+k1, +k2, +k3, +k4})
        if (key(a) != key(b)) return key(a) < key(b);
    if (a.quality != b.quality) return a.quality > b.quality;
    if (a.item.m.size != b.item.m.size) return a.item.m.size > b.item.m.size;
    if (const int c = a.item.m.name.compare(b.item.m.name); c != 0) return c < 0;
    return a.item.m.id < b.item.m.id;
}

QList<VersionKey> sortedKeys(const QList<LibraryItem> &versions) {
    QList<VersionKey> keys;
    for (const LibraryItem &v : versions) keys << VersionKey(v);
    std::stable_sort(keys.begin(), keys.end(), versionLess);
    return keys;
}

/// name (в нижнем регистре, без папки) — это base плюс хвост, и base кончается там, где кончается слово.
bool sameBase(const QString &name, const QString &base) {
    if (!name.startsWith(base)) return false;
    if (name.size() == base.size()) return true;
    const QChar c = name.at(base.size());
    return !(c.isLetter() || c.isDigit());
}

QString norm(const QString &p) { return QString(p).replace(QLatin1Char('\\'), QLatin1Char('/')); }

QString videoBase(const MFile &video) {
    const QString name = substringAfterLast(norm(video.path), QLatin1Char('/'));
    return substringBeforeLast(name, QLatin1Char('.'), name).toLower();
}

QList<MFile> take8(const QList<MFile> &l) { return l.mid(0, 8); }

} // namespace

// ---------------------------------------------------------------------------------------------------------------

std::optional<QString> AiTitle::posterQuery() const {
    if (!original || isBlank(*original)) return std::nullopt;
    return year ? QStringLiteral("%1 (%2)").arg(*original).arg(*year) : *original;
}

float Magnet::progress() const {
    if (size <= 0) return 0.f;
    return std::clamp(float(downloaded) / float(size), 0.f, 1.f);
}

float WatchInfo::fraction() const {
    if (len <= 0) return 0.f;
    return std::clamp(float(pos) / float(len), 0.f, 1.f);
}

std::optional<AiTitle> parseAiTitle(const QJsonObject *a) {
    if (!a) return std::nullopt;
    static const QStringList statuses{QStringLiteral("suggested"), QStringLiteral("accepted"), QStringLiteral("rejected"), QStringLiteral("none")};
    static const QStringList kinds{QStringLiteral("movie"), QStringLiteral("series"), QStringLiteral("collection")};
    const QString status = optString(*a, QStringLiteral("status"));
    if (!statuses.contains(status)) return std::nullopt;
    AiTitle t;
    t.base = optString(*a, QStringLiteral("base")).trimmed();
    if (hasValue(*a, QStringLiteral("season"))) t.season = int(optLong(*a, QStringLiteral("season")));
    t.model = optString(*a, QStringLiteral("model"));
    t.at = optLong(*a, QStringLiteral("at"));
    t.status = status;
    if (const QString k = optString(*a, QStringLiteral("kind")); kinds.contains(k)) t.kind = k;
    t.stale = optBool(*a, QStringLiteral("stale"), false);
    if (hasValue(*a, QStringLiteral("original")))
        if (const QString o = optString(*a, QStringLiteral("original")).trimmed(); !o.isEmpty()) t.original = o;
    if (hasValue(*a, QStringLiteral("year")))
        if (const int y = int(optLong(*a, QStringLiteral("year"))); y >= 1880 && y <= 2100) t.year = y;
    if (hasValue(*a, QStringLiteral("edition")))
        if (const QString ed = optString(*a, QStringLiteral("edition")).trimmed(); !ed.isEmpty()) t.edition = ed;
    if (hasValue(*a, QStringLiteral("canonical_id")))
        if (const QString cid = optString(*a, QStringLiteral("canonical_id")).trimmed(); !cid.isEmpty()) t.canonicalId = cid;
    t.filmsPending = optBool(*a, QStringLiteral("filmsPending"), false);
    for (const auto &value : a->value(QLatin1String("films")).toArray()) {
        const auto film = value.toObject();
        const QString title = optString(film, QStringLiteral("base")).trimmed();
        if (title.isEmpty()) continue;
        const auto year = optLong(film, QStringLiteral("year"));
        t.filmLabels << (year > 0 ? QStringLiteral("%1 (%2)").arg(title).arg(year) : title);
    }
    return t;
}

qint64 aiTitleReadyAt(const QJsonObject &json) { return optLong(json, QStringLiteral("aiTitleReadyAt")); }

static MediaMeta parseMediaMeta(const QJsonValue &value) {
    const QJsonObject json = value.toObject();
    MediaMeta meta;
    meta.title = json.value(QLatin1String("title")).toString().trimmed();
    meta.original = json.value(QLatin1String("original")).toString().trimmed();
    const int year = json.value(QLatin1String("year")).toInt();
    if (year > 0) meta.year = year;
    meta.kind = json.value(QLatin1String("kind")).toString();
    meta.edition = json.value(QLatin1String("edition")).toString();
    meta.source = json.value(QLatin1String("source")).toString();
    for (const auto &entry : json.value(QLatin1String("posterQueries")).toArray()) {
        const QString query = entry.toString().trimmed();
        if (!query.isEmpty()) meta.posterQueries << query;
    }
    const QString poster = json.value(QLatin1String("poster")).toString().trimmed();
    if (poster.startsWith(QLatin1String("/api/poster/img/"))) meta.poster = poster;
    meta.titleRu = json.value(QLatin1String("title_ru")).toString().trimmed();
    if (meta.titleRu.isEmpty()) meta.titleRu = json.value(QLatin1String("titleRu")).toString().trimmed();
    if (const QJsonValue animV = json.value(QLatin1String("animation")); animV.isBool()) meta.animation = animV.toBool();
    meta.lang = json.value(QLatin1String("lang")).toString().trimmed();
    return meta;
}

QList<Magnet> parseLibrary(const QJsonObject &json) {
    const QJsonValue arrV = json.value(QLatin1String("magnets"));
    if (!arrV.isArray()) return {};
    QList<Magnet> out;
    for (const QJsonValue &mv : arrV.toArray()) {
        if (!mv.isObject()) continue;
        const QJsonObject m = mv.toObject();
        Magnet g;
        const QJsonValue filesV = m.value(QLatin1String("files"));
        if (filesV.isArray()) {
            const QJsonArray fa = filesV.toArray();
            for (qsizetype j = 0; j < fa.size(); ++j) {
                if (!fa[j].isObject()) continue;
                const QJsonObject f = fa[j].toObject();
                MFile file;
                file.index = int(j);
                file.name = optString(f, QStringLiteral("name"));
                file.path = optString(f, QStringLiteral("path"));
                file.isFolder = optString(f, QStringLiteral("type")) == QLatin1String("folder");
                file.size = optLong(f, QStringLiteral("size"));
                if (const QString l = optString(f, QStringLiteral("sourceLink")); l.startsWith(QLatin1String("https://"))) file.link = l;
                const QString ftid = optString(f, QStringLiteral("tid")).trimmed();
                if (ftid.startsWith(QLatin1String("tmdb:movie:")) || ftid.startsWith(QLatin1String("tmdb:tv:"))
                    || ftid.startsWith(QLatin1String("cid:"))) {
                    file.tid = ftid;
                }
                file.meta = parseMediaMeta(f.value(QLatin1String("meta")));
                g.files << file;
            }
        }
        g.id = optLong(m, QStringLiteral("id"));
        g.name = ifBlank(optString(m, QStringLiteral("name")), QStringLiteral("Magnet %1").arg(g.id));
        g.status = optString(m, QStringLiteral("status"));
        g.statusCode = int(optLong(m, QStringLiteral("statusCode")));
        g.meta = parseMediaMeta(m.value(QLatin1String("meta")));
        g.tid = m.value(QStringLiteral("tid")).toString();
        g.size = optLong(m, QStringLiteral("size"));
        g.downloaded = optLong(m, QStringLiteral("downloaded"));
        g.canRemove = optBool(m, QStringLiteral("canRemove"), true);
        g.favorite = optBool(m, QStringLiteral("favorite"), false);
        g.mine = optBool(m, QStringLiteral("mine"), false);
        if (const QJsonValue av = m.value(QLatin1String("addedAt")); av.isDouble()) {
            const double d = av.toDouble();
            if (std::isfinite(d) && d > 0.0 && d < 9e15 && std::trunc(d) == d) {
                const qint64 v = qint64(d);
                if (v > 0) g.addedAt = v;
            }
        }
        const QJsonValue ai = m.value(QLatin1String("aiTitle"));
        if (ai.isObject()) {
            const QJsonObject aiObj = ai.toObject();
            g.aiTitle = parseAiTitle(&aiObj);
        }
        g.canAiTitle = optBool(m, QStringLiteral("canAiTitle"), false);
        out << g;
    }
    return out;
}

static QString normalizeSpaces(const QString &s) {
    return replaced(s, UNICODE_SPACES, QStringLiteral(" "));
}

std::optional<int> nameSeason(const QString &name) {
    const QString normalized = replaced(normalizeSpaces(name), NAME_SEASON_EP_RANGE, QStringLiteral(R"(\1)"));
    if (contains(NAME_SEASON_RANGE, normalized)) return std::nullopt;
    QSet<int> nums;
    auto it = NAME_SEASON.globalMatch(normalized);
    while (it.hasNext()) {
        const auto m = it.next();
        for (int g = 1; g <= m.lastCapturedIndex(); ++g)
            if (!m.captured(g).isEmpty()) { nums.insert(m.captured(g).toInt()); break; }
    }
    if (nums.size() != 1) return std::nullopt;
    const int n = *nums.begin();
    return n > 0 ? std::optional<int>(n) : std::nullopt;
}

static bool hasExplicitFileSeason(const QString &path) {
    const QString p = normalizeSpaces(QString(path).replace(QLatin1Char('\\'), QLatin1Char('/')));
    const QString name = substringAfterLast(p, QLatin1Char('/'));
    if (seasonOf(p)) return true;
    if (contains(SXXEYY, name) || contains(SXXEYY, p)) return true;
    if (contains(NXNN, name)) return true;
    if (contains(ANY_SEASON, p) || contains(DIR_S, p)) return true;
    return false;
}

static Playable withSingleSeason(const Playable &p, int season) {
    if (!p.isSeries() || p.seasons.size() != 1 || p.seasons.first().season == season) return p;
    QList<Episode> items = p.seasons.first().items;
    for (Episode &e : items) e.season = season;
    return Playable::series({Season{season, items}});
}

static QString tmdbTvIdOf(const QString &tid) {
    return tid.startsWith(QLatin1String("tmdb:tv:")) && tid.size() > 8 ? tid : QString();
}

static bool hasDisallowedBracketText(const QString &normalizedName) {
    auto it = BARE_BRACKETS.globalMatch(normalizedName);
    while (it.hasNext()) {
        const auto m = it.next();
        if (isBlank(normalizedName.left(m.capturedStart()))) continue; // ведущий тег релиз-группы
        QString inner = ifBlank(m.captured(1), ifBlank(m.captured(2), m.captured(3)));
        inner = replaced(inner, BARE_NOT_SEASON_PASS1, QStringLiteral(" "));
        inner = replaced(inner, BARE_NOT_SEASON_AUDIO, QStringLiteral(" "));
        inner = replaced(inner, BARE_BRACKET_RELEASE_WORDS, QStringLiteral(" "));
        if (contains(BARE_BRACKET_LEFTOVER, inner)) return true;
    }
    return false;
}

struct BareRefInfo {
    bool eligible = false;
    QString tmdbTvId;
    QString peerKey;
    QString metaTitleKey;
    QString metaOrigKey;
};

static std::optional<int> bareNameSeason(const Magnet &m, const Playable &p,
                                         const QStringList &ownAuthKeys,
                                         const QStringList &refKeys) {
    if (refKeys.isEmpty()) return std::nullopt;
    if (!p.isSeries() || p.seasons.size() != 1 || p.seasons.first().season != 1 || isCollection(p, &m)) return std::nullopt;
    if (const AiTitle *ai = m.acceptedAi(); ai && ai->season) return std::nullopt;
    const QString normName = normalizeSpaces(m.name);
    const QString normalizedSeasonCheck = replaced(normName, NAME_SEASON_EP_RANGE, QStringLiteral(R"(\1)"));
    if (nameSeason(normName) || contains(NAME_SEASON_RANGE, normalizedSeasonCheck)) return std::nullopt;
    for (const Episode &e : p.seasons.first().items)
        if (hasExplicitFileSeason(e.file.path)) return std::nullopt;
    if (hasDisallowedBracketText(normName)) return std::nullopt;

    QString s = replaced(normName, BARE_BRACKETS, QStringLiteral(" "));
    // Удаляем техтеги (12.5Mbps, H.265, 7.1, годы) до замены точек на пробелы.
    s = replaced(s, BARE_NOT_SEASON_PASS1, QStringLiteral(" "));
    s = replaced(s, BARE_NOT_SEASON_AUDIO, QStringLiteral(" "));
    s = replaced(s, BARE_DIGIT_DOT_DIGIT, QStringLiteral("\\1\x01\\2"));
    s = replaced(s, DOTS, QStringLiteral(" "));
    s = replaced(s, BARE_DOT_SENTINEL, QStringLiteral("."));
    s = replaced(s, TAGS, QString());
    s = replaced(s, SPACES, QStringLiteral(" ")).trimmed();
    s = replaced(s, BARE_EDGE_PUNCT, QString()).trimmed();
    const auto tm = BARE_TRAILING_NUM.match(s);
    if (!tm.hasMatch()) return std::nullopt;
    const QString prefix = replaced(tm.captured(1), BARE_EDGE_PUNCT, QString()).trimmed();
    if (isBlank(prefix) || contains(BARE_PART_TAIL, prefix)) return std::nullopt;
    const int n = tm.captured(2).toInt();
    if (n < 2 || n > 30) return std::nullopt;
    const QString prefixKey = titleKey(prefix);
    if (isBlank(prefixKey)) return std::nullopt;
    // Авторитетное совпадение с базой (например, original = "Cyberpunk: Edgerunners") разрешает сезон,
    // а совпадение только с полным названием с цифрой ("Show 2", "Babylon 5") запрещает перенумерацию.
    if (!ownAuthKeys.isEmpty()) {
        const QString fullKey = titleKey(prefix + QLatin1Char(' ') + QString::number(n));
        if (!ownAuthKeys.contains(prefixKey) && ownAuthKeys.contains(fullKey)) return std::nullopt;
    }
    return refKeys.contains(prefixKey) ? std::optional<int>(n) : std::nullopt;
}

std::optional<std::pair<int, int>> episodePair(const QString &path, int defaultSeason) {
    return parseEpisode(path, defaultSeason);
}

QString parseEdition(const QString &name) {
    if (isBlank(name)) return {};
    static const RE reExt = rx(NB + QStringLiteral(R"((?:extended|ext[\s._-]?cut|расширенн\p{L}*))") + NA, true);
    static const RE reDc = rx(NB + QStringLiteral(R"((?:director'?s?[\s._-]?cut|dc|режиссерск\p{L}*))") + NA, true);
    static const RE reUnr = rx(NB + QStringLiteral(R"((?:unrated|uncut|без[\s._-]?цензур\p{L}*))") + NA, true);
    static const RE reRem = rx(NB + QStringLiteral(R"((?:remaster(?:ed)?|ремастер\p{L}*))") + NA, true);
    static const RE reTh = rx(NB + QStringLiteral(R"((?:theatrical|театральн\p{L}*))") + NA, true);
    if (contains(reExt, name)) return QStringLiteral("extended");
    if (contains(reDc, name)) return QStringLiteral("directors_cut");
    if (contains(reUnr, name)) return QStringLiteral("unrated");
    if (contains(reRem, name)) return QStringLiteral("remastered");
    if (contains(reTh, name)) return QStringLiteral("theatrical");
    return {};
}

bool isDiscImage(const QString &nameOrUrl) {
    const QString path = nameOrUrl.section(QLatin1Char('?'), 0, 0).section(QLatin1Char('#'), 0, 0);
    return path.endsWith(QLatin1String(".iso"), Qt::CaseInsensitive);
}

std::optional<MFile> mainVideo(const Magnet &m) {
    QList<MFile> vids, real;
    for (const MFile &f : m.files)
        if (!f.isFolder && contains(VIDEO_EXT, f.path)) vids << f;
    for (const MFile &f : vids)
        if (!isDiscImage(f.path)) real << f;
    const QList<MFile> &pool = real.isEmpty() ? vids : real;
    if (pool.isEmpty()) return std::nullopt;
    const MFile *best = &pool.first();
    for (const MFile &f : pool)
        if (f.size > best->size) best = &f;
    return *best;
}

Playable buildPlayable(const Magnet &m) {
    Playable p = applyAiTitle(playableByFiles(m), m);
    if (m.meta.authoritative()) {
        QStringList ownKeys;
        if (!m.meta.title.isEmpty()) ownKeys << titleKey(m.meta.title);
        if (!m.meta.original.isEmpty()) ownKeys << titleKey(m.meta.original);
        ownKeys.removeAll(QString());
        if (const auto s = bareNameSeason(m, p, ownKeys, ownKeys)) p = withSingleSeason(p, *s);
    }
    return p;
}

bool isCollection(const Playable &p, const Magnet *m) {
    if (m && m->meta.authoritative() && !m->meta.kind.isEmpty()) return m->meta.kind == QLatin1String("collection");
    if (m)
        if (const AiTitle *ai = m->acceptedAi(); ai && ai->kind) return *ai->kind == QLatin1String("collection");
    if (!p.isSeries()) return false;
    if (firstTitle(p)) return true;
    return m && contains(COLLECTION_STRONG, m->name) && !contains(SERIES_HINT, m->name);
}

QString collectionKindLabel(CollectionKind k) {
    switch (k) {
    case CollectionKind::Trilogy: return QStringLiteral("Кинотрилогия");
    case CollectionKind::Dilogy: return QStringLiteral("Дилогия");
    case CollectionKind::Tetralogy: return QStringLiteral("Кинотетралогия");
    case CollectionKind::Compilation: return QStringLiteral("Сборник");
    case CollectionKind::Anthology: return QStringLiteral("Антология");
    case CollectionKind::Collection: return QStringLiteral("Коллекция");
    case CollectionKind::Franchise: break;
    }
    return QStringLiteral("Кинофраншиза");
}

QString collectionKindTrKey(CollectionKind k) {
    switch (k) {
    case CollectionKind::Trilogy: return QStringLiteral("library.kinotrilogiya");
    case CollectionKind::Dilogy: return QStringLiteral("library.dilogiya");
    case CollectionKind::Tetralogy: return QStringLiteral("library.kinotetralogiya");
    case CollectionKind::Compilation: return QStringLiteral("library.sbornik");
    case CollectionKind::Anthology: return QStringLiteral("library.antologiya");
    case CollectionKind::Collection: return QStringLiteral("library.kollektsiya");
    case CollectionKind::Franchise: break;
    }
    return QStringLiteral("library.kinofranshiza");
}

CollectionKind collectionKind(int filmCount, const QString &name) {
    if (contains(KIND_TRILOGY, name)) return CollectionKind::Trilogy;
    if (contains(KIND_DILOGY, name)) return CollectionKind::Dilogy;
    if (contains(KIND_TETRALOGY, name)) return CollectionKind::Tetralogy;
    if (filmCount == 2) return CollectionKind::Dilogy;
    if (filmCount == 3) return CollectionKind::Trilogy;
    if (filmCount == 4) return CollectionKind::Tetralogy;
    if (contains(KIND_COMPILATION, name)) return CollectionKind::Compilation;
    if (contains(KIND_ANTHOLOGY, name)) return CollectionKind::Anthology;
    if (contains(KIND_COLLECTION, name)) return CollectionKind::Collection;
    return CollectionKind::Franchise;
}

QString pluralRu(int n, const QString &one, const QString &few, const QString &many) {
    if (n % 10 == 1 && n % 100 != 11) return one;
    if (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14)) return few;
    return many;
}

QString filmCountRu(int count) {
    return QString::number(count) + QLatin1Char(' ') + pluralRu(count, QStringLiteral("фильм"), QStringLiteral("фильма"), QStringLiteral("фильмов"));
}

QList<Episode> collectionFilms(const LibraryItem &item) {
    QList<Episode> out;
    if (!isCollection(item.playable, &item.m) || !item.playable.isSeries()) return out;
    for (const Season &s : item.playable.seasons) out << s.items;
    return out;
}

static bool isCollectionBonusFile(const MFile &file) {
    const QString path = norm(file.path).toLower().replace(QChar(u'ё'), QChar(u'е'));
    const QString base = substringBeforeLast(substringAfterLast(path, QLatin1Char('/')), QLatin1Char('.'),
                                             substringAfterLast(path, QLatin1Char('/')));
    const QString name = file.name.toLower().replace(QChar(u'ё'), QChar(u'е'));
    const QString nameBase = substringBeforeLast(name, QLatin1Char('.'), name);
    return contains(EXTRAS, path) || contains(SAMPLE, path) || contains(COLLECTION_BONUS_PATH, path)
        || contains(COLLECTION_BONUS_NAME, base) || contains(COLLECTION_BONUS_NAME, nameBase);
}

QList<MFile> collectionFallbackCandidates(const LibraryItem &item, int limit) {
    QList<MFile> out;
    if (limit <= 0 || !isCollection(item.playable, &item.m)) return out;
    QSet<QString> seenPaths;
    QSet<QString> seenTitles;
    for (const Episode &ep : collectionFilms(item)) {
        const MFile &f = ep.file;
        if (f.isFolder) continue;
        const QString normalizedPath = norm(f.path).toLower();
        if (normalizedPath.isEmpty() && isBlank(f.name)) continue;
        if (isCollectionBonusFile(f)) continue;
        if (!normalizedPath.isEmpty() && seenPaths.contains(normalizedPath)) continue;

        const QString base = isBlank(f.name) ? basename(f.path) : f.name;
        const bool hasLetter = std::any_of(base.cbegin(), base.cend(), [](QChar c) { return c.isLetter(); });
        const QString raw = (hasLetter || f.path.isEmpty()) ? base : f.path;
        const QString titleForKey = f.meta.authoritative() && !f.meta.title.isEmpty()
            ? f.meta.title : cleanCollectionFilmTitle(raw);
        const QString keyTitle = titleKey(titleForKey);
        const std::optional<int> year = f.meta.year ? f.meta.year
            : extractYear(raw) ? extractYear(raw) : extractYear(f.path);
        const QString dedupKey = keyTitle.isEmpty()
            ? QString() : keyTitle + QLatin1Char('|') + (year ? QString::number(*year) : QString());
        if (!dedupKey.isEmpty() && seenTitles.contains(dedupKey)) continue;

        if (!normalizedPath.isEmpty()) seenPaths.insert(normalizedPath);
        if (!dedupKey.isEmpty()) seenTitles.insert(dedupKey);
        out << f;
        if (out.size() >= limit) break;
    }
    return out;
}

QString cleanCollectionFilmTitle(const QString &raw) {
    const QString withoutExt = replaced(raw, EXT, QString());
    const QString withoutGroups = stripLeadingGroups(withoutExt);
    if (withoutExt.startsWith(QLatin1Char('[')) && withoutGroups.startsWith(QLatin1Char('['))) return cleanTitle(withoutExt);
    const QString stripped = replaced(withoutGroups, TRACK_PREFIX, QString()).trimmed();
    const QString cleaned = cleanTitle(ifBlank(stripped, withoutExt));
    return ifBlank(cleaned, cleanTitle(raw));
}

QString collectionFileTitle(const Magnet &m, const MFile &file, const std::optional<QString> &baseTitleOpt) {
    if (file.meta.authoritative() && !file.meta.title.isEmpty()) return file.meta.title;
    const QString baseTitle = baseTitleOpt.value_or(cleanTitle(m.name));
    const QString raw = fileRawName(file);
    const QString cleaned = cleanCollectionFilmTitle(raw);
    const QString coreBase = collectionBase(baseTitle);
    if (!isBlank(cleaned) && !isBlank(coreBase) && !cleaned.contains(coreBase, Qt::CaseInsensitive)) return coreBase + QStringLiteral(": ") + cleaned;
    if (!isBlank(cleaned)) return cleaned;
    return cleanTitle(raw);
}

QStringList collectionFilePosterQueries(const Magnet &m, const MFile &file, const std::optional<QString> &baseTitleOpt) {
    if (file.meta.authoritative() && !file.meta.title.isEmpty()) {
        if (!file.meta.posterQueries.isEmpty()) return file.meta.posterQueries;
        if (file.meta.year) return {QStringLiteral("%1 (%2)").arg(file.meta.title).arg(*file.meta.year), file.meta.title};
        return {file.meta.title};
    }
    const QString baseTitle = baseTitleOpt.value_or(cleanTitle(m.name));
    const QString raw = fileRawName(file);
    const QString withoutExt = replaced(raw, EXT, QString());
    auto year = extractYear(withoutExt);
    if (!year) year = extractYear(substringBeforeLast(file.path, QLatin1Char('/'), QString()));
    QString film;
    for (const QString &part : cleanCollectionFilmTitle(withoutExt).split(QLatin1Char('/')))
        if (!isBlank(part.trimmed())) { film = part.trimmed(); break; }
    const QString base = collectionBase(baseTitle);
    auto withYear = [&](const QString &q) { return year ? QStringLiteral("%1 (%2)").arg(q).arg(*year) : q; };
    QStringList out;
    auto add = [&](const QString &q) { if (!out.contains(q)) out << q; };
    if (!isBlank(film)) { add(withYear(film)); add(film); }
    if (base.size() >= 2 && !isBlank(film) && !film.contains(base, Qt::CaseInsensitive)) {
        add(withYear(base + QStringLiteral(": ") + film));
        add(base + QStringLiteral(": ") + film);
    }
    for (const QString &b : collectionBases(baseTitle))
        if (b.size() >= 2) add(b);
    add(cleanTitle(m.name));
    return out.mid(0, MAX_FILM_QUERIES);
}

QStringList continueItemPosterQueries(const LibraryItem &item, const MFile &file) {
    if (isCollection(item.playable, &item.m)) return collectionFilePosterQueries(item.m, file, item.baseTitle);
    return item.posterQueries;
}

QStringList seriesHeroQueries(const LibraryItem &item) {
    const auto year = releaseYear(item);
    if (!year) return item.posterQueries;

    const auto *ai = item.m.acceptedAi();
    const auto aiQuery = ai && ai->year ? ai->posterQuery() : std::nullopt;
    QStringList queries;
    for (const QString &q : item.posterQueries) {
        if (q.trimmed().isEmpty()) continue;
        queries << (aiQuery == q ? q : QStringLiteral("%1 (%2)").arg(q).arg(*year));
    }
    queries << item.posterQueries;
    queries.removeDuplicates();
    return queries;
}

QString continueItemTitle(const LibraryItem &item, const MFile &file) {
    if (isCollection(item.playable, &item.m)) return collectionFileTitle(item.m, file, item.baseTitle);
    return item.baseTitle;
}

Playable applyAiTitle(const Playable &p, const Magnet &m) {
    const AiTitle *ai = m.acceptedAi();
    const QString kind = (m.meta.authoritative() && !m.meta.kind.isEmpty()) ? m.meta.kind : (ai ? ai->kind.value_or(QString()) : QString());
    const auto season = ai ? ai->season : std::nullopt;
    if (kind.isEmpty() && !season) return p;
    const QList<MFile> vids = videosOf(m);
    QList<MFile> main = withoutExtras(vids);
    if (main.isEmpty()) main = vids;
    Playable out = p;
    if (kind == QLatin1String("movie")) {
        if (p.isSeries())
            if (auto v = mainVideo(m)) out = Playable::movie(*v);
    } else if (kind == QLatin1String("series")) {
        if ((p.isMovie() || isCollection(p)) && main.size() >= 2) {
            const int s = season && *season > 0 ? *season : 1;
            QList<Episode> eps;
            const QList<MFile> sorted = sortedByName(main);
            for (qsizetype i = 0; i < sorted.size(); ++i) eps << Episode{s, int(i + 1), sorted[i], std::nullopt};
            out = Playable::series({Season{s, eps}});
        }
    } else if (kind == QLatin1String("collection")) {
        if ((p.isMovie() || (p.isSeries() && !isCollection(p))) && main.size() >= 2) {
            QList<Episode> eps;
            const QList<MFile> sorted = sortedByName(main);
            for (qsizetype i = 0; i < sorted.size(); ++i) {
                const QString title = sorted[i].meta.authoritative() && !sorted[i].meta.title.isEmpty()
                    ? sorted[i].meta.title
                    : ifBlank(cleanTitle(basename(sorted[i].path)), QStringLiteral("Фильм %1").arg(i + 1));
                eps << Episode{1, int(i + 1), sorted[i], title};
            }
            out = Playable::series({Season{1, eps}});
        }
    }
    if (season && *season > 0 && out.isSeries() && out.seasons.size() == 1 && !isCollection(out) && out.seasons.first().season != *season) {
        const int s = *season;
        QList<Episode> items = out.seasons.first().items;
        for (Episode &e : items) e.season = s;
        out = Playable::series({Season{s, items}});
    }
    return out;
}

QString cleanTitle(const QString &value) { return parseReleaseName(value).title; }

QString titleKey(const QString &baseTitle) {
    const QString plain = baseTitle.toLower().replace(QChar(u'ё'), QChar(u'е'));
    const QString key = replaced(replaced(plain, SEASON_NOISE, QStringLiteral(" ")), NON_WORD, QStringLiteral(" ")).trimmed();
    return ifBlank(key, replaced(plain, NON_WORD, QStringLiteral(" ")).trimmed());
}

QString formatBytes(qint64 value) {
    if (value <= 0) return QStringLiteral("—");
    static const char *units[] = {"B", "KB", "MB", "GB", "TB"};
    double v = double(value);
    int i = 0;
    while (v >= 1024 && i < 4) { v /= 1024; ++i; }
    if (i == 0) return QStringLiteral("%1 B").arg(value);
    return QString::number(v, 'f', 1) + QLatin1Char(' ') + QLatin1String(units[i]);
}

QString statusRu(const Magnet &m) {
    if (m.ready()) return QStringLiteral("Готово");
    if (m.failed()) return ifBlank(m.status, QStringLiteral("Ошибка"));
    if (m.status.compare(QLatin1String("Downloading"), Qt::CaseInsensitive) == 0) return QStringLiteral("Загрузка");
    if (isBlank(m.status)) return QStringLiteral("Обработка");
    return m.status;
}

QString tileTitle(const LibraryItem &item, const std::function<std::optional<QString>(const QString &)> &ruTitleOf,
                  const QString &originalTitle) {
    static const RE cyrillic(QStringLiteral(R"(\p{Cyrillic})"));
    if (item.m.meta.authoritative()) {
        if (!isBlank(item.m.meta.titleRu)) return item.m.meta.titleRu.trimmed();
        if (!item.m.meta.title.isEmpty()) return item.m.meta.title;
    }
    if (item.m.acceptedAi()) return item.baseTitle;
    if (isCollection(item.playable, &item.m)) {
        if (!contains(cyrillic, item.baseTitle)) {
            if (!isBlank(item.m.meta.titleRu) && contains(cyrillic, item.m.meta.titleRu))
                return item.m.meta.titleRu.trimmed();
            for (const QString &q : item.posterQueries)
                if (auto t = ruTitleOf(q.toLower()); t && contains(cyrillic, *t)) return *t;
        }
        return item.baseTitle;
    }
    if (!isBlank(item.m.meta.titleRu)) return item.m.meta.titleRu.trimmed();
    for (const QString &q : item.posterQueries)
        if (auto t = ruTitleOf(q.toLower()); t && !isBlank(*t)) return *t;
    return !isBlank(originalTitle) ? originalTitle.trimmed() : item.baseTitle;
}

QString episodeLabel(const QString &base, const Season &s, const Episode &e) {
    if (e.file.meta.authoritative() && !e.file.meta.title.isEmpty()) return e.file.meta.title;
    if (e.title) return *e.title;
    return base + QStringLiteral(" · ") + (s.season == 0 ? QStringLiteral("Спец.") : QStringLiteral("S") + pad2(s.season)) + QStringLiteral("E") + pad2(e.episode);
}

std::optional<Season> watchedSeason(const LibraryItem &item, const QString &path) {
    if (!item.playable.isSeries() || isCollection(item.playable, &item.m)) return std::nullopt;
    for (const Season &s : item.playable.seasons)
        for (const Episode &e : s.items)
            if (e.file.path == path) return s;
    return std::nullopt;
}

static void fillCachedKeys(LibraryItem &item);

LibraryItem LibraryItem::withAiTitle(const std::optional<AiTitle> &ai) const {
    LibraryItem out = *this;
    const auto releaseFields = [](const AiTitle &title) {
        return std::tie(title.base, title.original, title.year, title.kind, title.season, title.edition, title.canonicalId);
    };
    out.m.aiTitle = ai;
    const auto *previous = m.acceptedAi();
    const auto *next = out.m.acceptedAi();
    if (bool(previous) != bool(next) || (previous && next && releaseFields(*previous) != releaseFields(*next)))
        out.m.meta = {};
    out.baseTitle = titleOf(out.m);
    out.playable = buildPlayable(out.m);
    out.posterQueries = posterQueriesOf(out.m, out.baseTitle, out.playable);
    out.searchText = searchTextOf(out.m);
    fillCachedKeys(out);
    return out;
}

static void fillCachedKeys(LibraryItem &item) {
    item.groupKind = item.playable.isMovie() ? QStringLiteral("m")
        : isCollection(item.playable, &item.m) ? QStringLiteral("c") : QStringLiteral("s");
    QString ed;
    if (!item.m.meta.edition.isEmpty()) {
        if (item.m.meta.edition != QLatin1String("default")) ed = item.m.meta.edition;
    } else if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->edition && !ai->edition->isEmpty()) {
        const QString &e = *ai->edition;
        if (e == QLatin1String("theatrical") || e == QLatin1String("extended") || e == QLatin1String("directors_cut") ||
            e == QLatin1String("unrated") || e == QLatin1String("remastered"))
            ed = e;
    }
    if (ed.isEmpty() && item.m.meta.edition.isEmpty()) ed = parseEdition(item.m.name);
    item.groupEdKey = ed.isEmpty() ? QString() : (QLatin1Char('|') + ed);
    if (isBlank(item.baseTitle)) {
        item.groupFallbackKey.clear();
    } else if (item.groupKind == QLatin1String("m")) {
        QString year;
        if (item.m.meta.year) year = QString::number(*item.m.meta.year);
        else if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->year) year = QString::number(*ai->year);
        else if (const auto y = YEAR_IN_NAME.match(item.m.name); y.hasMatch()) year = y.captured(0);
        item.groupFallbackKey = QStringLiteral("m|") + titleKey(item.baseTitle) + QLatin1Char('|') + year;
    } else {
        item.groupFallbackKey = item.groupKind + QLatin1Char('|') + titleKey(item.baseTitle);
    }
    item.cachedVersionKey = CachedVersionKey{
        itemSeasons(item),
        itemPart(item),
        releaseYear(item),
        smartQualityScore(item.m.name),
        true
    };
}

QList<LibraryItem> prepareItems(const QList<Magnet> &list) {
    QList<LibraryItem> out;
    out.reserve(list.size());
    for (const Magnet &m : list) {
        const QString base = titleOf(m);
        const Playable playable = buildPlayable(m);
        LibraryItem item{m, playable, base, posterQueriesOf(m, base, playable), searchTextOf(m)};
        fillCachedKeys(item);
        out << std::move(item);
    }
    return out;
}

namespace {
QString searchNorm(const QString &s) {
    static const QRegularExpression sep(QStringLiteral(R"([._\-–—:;,!?'"«»()\[\]{}|/\\\s]+)"));
    QString out = s.toLower();
    out.replace(QChar(0x0451), QChar(0x0435)); // ё -> е
    out.replace(sep, QStringLiteral(" "));
    return out.trimmed();
}

QString translitFold(const QString &norm) {
    QString out;
    out.reserve(norm.size());
    for (const QChar c : norm) {
        switch (c.unicode()) {
        case 0x0430: out += QLatin1Char('a'); break; // а
        case 0x0431: out += QLatin1Char('b'); break; // б
        case 0x0432: out += QLatin1Char('v'); break; // в
        case 0x0433: out += QLatin1Char('g'); break; // г
        case 0x0434: out += QLatin1Char('d'); break; // д
        case 0x0435: case 0x0451: case 0x044D: out += QLatin1Char('e'); break; // е, ё, э
        case 0x0436: out += QStringLiteral("zh"); break; // ж
        case 0x0437: out += QLatin1Char('z'); break; // з
        case 0x0438: out += QLatin1Char('i'); break; // и
        case 0x0439: case 0x044B: out += QLatin1Char('y'); break; // й, ы
        case 0x043A: out += QLatin1Char('k'); break; // к
        case 0x043B: out += QLatin1Char('l'); break; // л
        case 0x043C: out += QLatin1Char('m'); break; // м
        case 0x043D: out += QLatin1Char('n'); break; // н
        case 0x043E: out += QLatin1Char('o'); break; // о
        case 0x043F: out += QLatin1Char('p'); break; // п
        case 0x0440: out += QLatin1Char('r'); break; // р
        case 0x0441: out += QLatin1Char('s'); break; // с
        case 0x0442: out += QLatin1Char('t'); break; // т
        case 0x0443: out += QLatin1Char('u'); break; // у
        case 0x0444: out += QLatin1Char('f'); break; // ф
        case 0x0445: out += QLatin1Char('h'); break; // х
        case 0x0446: out += QStringLiteral("ts"); break; // ц
        case 0x0447: out += QStringLiteral("ch"); break; // ч
        case 0x0448: out += QStringLiteral("sh"); break; // ш
        case 0x0449: out += QStringLiteral("sch"); break; // щ
        case 0x044A: case 0x044C: break; // ъ, ь
        case 0x044E: out += QStringLiteral("yu"); break; // ю
        case 0x044F: out += QStringLiteral("ya"); break; // я
        default: out += c; break;
        }
    }
    out.replace(QStringLiteral("shch"), QStringLiteral("sch"));
    out.replace(QStringLiteral("kh"), QStringLiteral("h"));
    out.replace(QStringLiteral("yo"), QStringLiteral("e"));
    return out;
}
} // namespace

bool matchesLibrarySearch(const LibraryItem &item, const QString &displayTitle, const QString &query) {
    const QString nq = searchNorm(query);
    if (nq.isEmpty()) return true;
    const QString hay = searchNorm(item.searchText + QLatin1Char('\n') + displayTitle);
    if (hay.contains(nq)) return true;
    const QString tq = translitFold(nq);
    return !tq.isEmpty() && translitFold(hay).contains(tq);
}

QString seriesLine(const Playable &p) {
    QList<int> nums;
    int eps = 0;
    for (const Season &s : p.seasons) {
        if (s.season > 0) nums << s.season;
        eps += int(s.items.size());
    }
    if (firstTitle(p)) return filmCountRu(eps);
    QString range;
    if (nums.size() == 1) range = QStringLiteral("Сезон %1 · ").arg(nums.first());
    else if (nums.size() > 1)
        range = QStringLiteral("Сезоны %1–%2 · ").arg(*std::min_element(nums.begin(), nums.end())).arg(*std::max_element(nums.begin(), nums.end()));
    return range + episodesRu(eps);
}

std::optional<int> extractYear(const QString &name) { return parseReleaseName(name).year; }

std::optional<int> releaseYear(const LibraryItem &item) {
    if (item.m.meta.year) return item.m.meta.year;
    if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->year && *ai->year <= latestYear()) return ai->year;
    if (auto y = extractYear(item.m.name)) return y;
    if (auto y = extractYear(item.baseTitle)) return y;
    for (const MFile &f : item.m.files)
        if (auto y = extractYear(ifBlank(f.name, f.path))) return y;
    return std::nullopt;
}

static inline bool isAsciiDigit(QChar c) { return c >= QLatin1Char('0') && c <= QLatin1Char('9'); }
static inline bool isRomanChar(QChar c) {
    return c == QLatin1Char('i') || c == QLatin1Char('I') ||
           c == QLatin1Char('v') || c == QLatin1Char('V') ||
           c == QLatin1Char('x') || c == QLatin1Char('X');
}

static std::optional<int> partAfterBase(const QString &text, const QString &baseTitle) {
    const qsizetype baseLen = baseTitle.size();
    const qsizetype textLen = text.size();
    qsizetype from = 0;
    while (from <= textLen - baseLen) {
        const qsizetype idx = text.indexOf(baseTitle, from, Qt::CaseInsensitive);
        if (idx < 0) return std::nullopt;
        from = idx + 1;
        if (idx > 0 && text[idx - 1].isLetterOrNumber()) continue;
        qsizetype i = idx + baseLen;
        if (i >= textLen || !text[i].isSpace()) continue;
        while (i < textLen && text[i].isSpace()) ++i;
        if (i >= textLen) return std::nullopt;
        const QChar c = text[i];
        qsizetype end = i;
        if (isAsciiDigit(c)) {
            while (end < textLen && end - i < 2 && isAsciiDigit(text[end])) ++end;
        } else if (isRomanChar(c)) {
            while (end < textLen && end - i < 4 && isRomanChar(text[end])) ++end;
        } else {
            continue;
        }
        if (end < textLen && text[end].isLetterOrNumber()) continue;
        if (auto n = numberOrRoman(text.mid(i, end - i))) return n;
    }
    return std::nullopt;
}

std::optional<int> itemPart(const LibraryItem &item) {
    const QString &text = item.m.name;
    if (const auto m = PART_EXPLICIT.match(text); m.hasMatch())
        if (auto n = numberOrRoman(m.captured(1))) return n;
    if (const auto m = PART_ORDINAL.match(text); m.hasMatch()) {
        bool ok = false;
        const int n = m.captured(1).toInt(&ok);
        if (ok) return n;
    }
    if (!isBlank(item.baseTitle)) {
        if (auto n = partAfterBase(text, item.baseTitle)) return n;
    }
    return std::nullopt;
}

int smartQualityScore(const QString &name) {
    // Вызывается на каждую раздачу при каждой группировке версий: шаблоны компилируются один раз, а не на каждый вызов
    static const auto rx = [](const char *pat) {
        return QRegularExpression(QString::fromUtf8(pat), QRegularExpression::CaseInsensitiveOption);
    };
    static const QRegularExpression re4k = rx(R"((?:^|[^a-z0-9])(?:2160p|4k|uhd)(?![a-z])|(?:^|\D)3840(?!\d))");
    static const QRegularExpression re1080 = rx(R"((?:^|\D)1080[pi](?![a-z])|(?:^|\D)1920(?!\d))");
    static const QRegularExpression re720 = rx(R"((?:^|\D)720p(?![a-z])|(?:^|\D)1280(?!\d))");
    static const QRegularExpression reDv = rx(R"(dolby[\s._-]?vision|dovi|(?:^|[^a-z])dv(?![a-z]))");
    static const QRegularExpression reHdr10p = rx(R"(hdr10\+|hdr10plus)");
    static const QRegularExpression reHdr = rx(R"(hdr10|(?:^|[^a-z])hdr(?![a-z]))");
    static const QRegularExpression re10bit = rx(R"(10[\s._-]?bit|hi10p)");
    static const QRegularExpression reAtmosDtsx = rx(R"(atmos(?![a-z])|dts[:._-]?x(?![a-z0-9]))");
    static const QRegularExpression reTruehd = rx(R"(truehd)");
    static const QRegularExpression reDtshd = rx(R"(dts[\s._-]?hd)");
    static const QRegularExpression reDtsDdp = rx(R"((?:^|[^a-z])dts(?![a-z])|dd\+|(?:^|[^a-z])ddp(?![a-z])|(?:^|[^a-z])e[\s._-]?ac[\s._-]?3(?!\d))");
    static const QRegularExpression reAc3 = rx(R"((?:^|[^a-z])ac[\s._-]?3(?!\d)|(?:^|[^a-z])dd[\s._-]?5\.1|(?:^|[^\d.])5\.1(?!\d))");
    static const QRegularExpression reRemux = rx(R"(remux)");
    static const QRegularExpression reBluray = rx(R"(bdrip|brrip|blu[\s._-]?ray)");
    static const QRegularExpression reWeb = rx(R"((?:^|[^a-z])web(?:[\s._-]?(?:dl|rip))?(?![a-z]))");

    const QString l = name.toLower();

    int rScore = 100;
    if (l.contains(re4k)) rScore = 400;
    else if (l.contains(re1080)) rScore = 300;
    else if (l.contains(re720)) rScore = 200;

    int vScore = 0;
    if (l.contains(reDv)) vScore = 40;
    else if (l.contains(reHdr10p)) vScore = 30;
    else if (l.contains(reHdr)) vScore = 20;
    else if (l.contains(re10bit)) vScore = 10;

    int aScore = 0;
    if (l.contains(reAtmosDtsx)) aScore = 40;
    else if (l.contains(reTruehd)) aScore = 35;
    else if (l.contains(reDtshd)) aScore = 30;
    else if (l.contains(reDtsDdp)) aScore = 20;
    else if (l.contains(reAc3)) aScore = 10;

    int sScore = 0;
    if (l.contains(reRemux)) sScore = 25;
    else if (l.contains(reBluray)) sScore = 15;
    else if (l.contains(reWeb)) sScore = 10;

    return rScore + vScore + aScore + sScore;
}

int qualityScore(const QString &name) {
    const QString l = name.toLower();
    auto has = [&](const char *s) { return l.contains(QLatin1String(s)); };
    if (has("2160p") || has("4k") || has("3840")) return 4;
    if (has("1080p") || has("1080i") || has("1920")) return 3;
    if (has("720p") || has("1280")) return 2;
    if (has("480p") || has("576p") || has("dvd")) return 1;
    return 0;
}

std::optional<std::pair<int, int>> itemSeasons(const LibraryItem &item) {
    if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->season) return std::pair{*ai->season, *ai->season};
    if (item.playable.isSeries()) {
        if (firstTitle(item.playable)) return std::nullopt; // сборник фильмов, не сериал
        if (!item.playable.seasons.isEmpty()) {
            int mn = INT_MAX, mx = INT_MIN;
            for (const Season &s : item.playable.seasons) { mn = std::min(mn, s.season); mx = std::max(mx, s.season); }
            return std::pair{mn, mx};
        }
    }
    if (const auto r = SEASON_RANGE_REGEX.match(item.m.name); r.hasMatch()) {
        bool ok1 = false, ok2 = false;
        const int mn = ifBlank(r.captured(1), r.captured(3)).toInt(&ok1);
        const int mx = ifBlank(r.captured(2), r.captured(4)).toInt(&ok2);
        if (ok1 && ok2) return std::pair{mn, mx};
    }
    auto single = ANY_SEASON.match(item.m.name);
    if (!single.hasMatch()) single = SXXEYY.match(item.m.name);
    if (single.hasMatch()) {
        bool ok = false;
        const int s = single.captured(1).toInt(&ok);
        if (ok) return std::pair{s, s};
    }
    if (item.playable.isMovie()) {
        if (auto s = seasonOf(item.playable.file.path)) return std::pair{*s, *s};
        if (auto e = parseEpisode(item.playable.file.path)) return std::pair{e->first, e->first};
    }
    return std::nullopt;
}

QList<LibraryItem> sortVersions(const QList<LibraryItem> &versions) {
    if (versions.size() <= 1) return versions;
    QList<LibraryItem> out;
    for (const VersionKey &k : sortedKeys(versions)) out << k.item;
    return out;
}

QList<VersionSection> versionSections(const QList<LibraryItem> &versions) {
    if (versions.isEmpty()) return {};
    const QList<VersionKey> keys = sortedKeys(versions);
    QList<LibraryItem> sorted;
    for (const VersionKey &k : keys) sorted << k.item;
    QStringList titles;
    const bool anySeasons = std::any_of(keys.begin(), keys.end(), [](const VersionKey &k) { return k.seasons.has_value(); });
    if (anySeasons) {
        for (const VersionKey &k : keys) {
            if (!k.seasons) titles << QStringLiteral("Дополнительно");
            else if (k.seasons->first == 0) titles << QStringLiteral("Спецвыпуски");
            else if (k.seasons->first == k.seasons->second) titles << QStringLiteral("Сезон %1").arg(k.seasons->first);
            else titles << QStringLiteral("Сезоны %1–%2").arg(k.seasons->first).arg(k.seasons->second);
        }
    } else {
        QSet<int> years, parts;
        for (const VersionKey &k : keys) {
            if (k.year) years.insert(*k.year);
            if (k.part) parts.insert(*k.part);
        }
        if (years.size() <= 1 && parts.size() <= 1) return {VersionSection{std::nullopt, sorted}};
        for (const VersionKey &k : keys) {
            if (k.year && k.part) titles << QStringLiteral("%1 год · Часть %2").arg(*k.year).arg(*k.part);
            else if (k.year) titles << QStringLiteral("%1 год").arg(*k.year);
            else if (k.part) titles << QStringLiteral("Часть %1").arg(*k.part);
            else titles << QStringLiteral("Другая версия");
        }
    }
    QStringList distinct = titles;
    distinct.removeDuplicates();
    if (distinct.size() <= 1) return {VersionSection{std::nullopt, sorted}};
    QList<VersionSection> out;
    for (const QString &t : distinct) {
        VersionSection s{t, {}};
        for (qsizetype i = 0; i < sorted.size(); ++i)
            if (titles[i] == t) s.items << sorted[i];
        out << s;
    }
    return out;
}

QString versionLine(const LibraryItem &v, bool inSection) {
    const QList<Episode> films = collectionFilms(v);
    if (!films.isEmpty()) return collectionKindLabel(collectionKind(int(films.size()), v.m.name)) + QStringLiteral(" • ") + filmCountRu(int(films.size()));
    if (v.playable.isSeries()) {
        if (!inSection) return seriesLine(v.playable);
        const auto range = itemSeasons(v);
        int count = 0;
        for (const Season &s : v.playable.seasons) count += int(s.items.size());
        const QString eps = episodesRu(count);
        return range && range->first != range->second ? QStringLiteral("Сезоны %1–%2 · ").arg(range->first).arg(range->second) + eps : eps;
    }
    if (inSection) return {};
    if (auto y = releaseYear(v)) return QStringLiteral("%1 год").arg(*y);
    return {};
}

std::pair<QList<LibraryItem>, QHash<qint64, QList<LibraryItem>>> groupVersions(
    const QList<LibraryItem> &list, const PosterOf &posterOf) {
    return groupVersions(list, posterOf, VersionGrouping::SameEdition);
}

std::pair<QList<LibraryItem>, QHash<qint64, QList<LibraryItem>>> groupVersions(
    const QList<LibraryItem> &list, const PosterOf &posterOf, VersionGrouping grouping) {
    QHash<QString, int> byKey;       // ключ → номер группы
    QList<QList<LibraryItem>> groups;
    QList<LibraryItem> shown;
    shown.reserve(list.size());
    for (const LibraryItem &it : list) {
        const QString &base = it.baseTitle;
        if (it.playable.isNone() || !it.m.ready() || isBlank(base)) { shown << it; continue; }
        const bool collection = isCollection(it.playable, &it.m);
        const QString kind = it.groupKind.isEmpty()
                                 ? (it.playable.isMovie() ? QStringLiteral("m") : collection ? QStringLiteral("c") : QStringLiteral("s"))
                                 : it.groupKind;
        QString edKey;
        if (grouping != VersionGrouping::AllMovieEditions || !it.playable.isMovie()) {
            if (!it.groupKind.isEmpty()) {
                edKey = it.groupEdKey;
            } else {
                QString ed;
                if (!it.m.meta.edition.isEmpty()) {
                    if (it.m.meta.edition != QLatin1String("default")) ed = it.m.meta.edition;
                } else if (const AiTitle *ai = it.m.acceptedAi(); ai && ai->edition && !ai->edition->isEmpty()) {
                    const QString &e = *ai->edition;
                    if (e == QLatin1String("theatrical") || e == QLatin1String("extended") || e == QLatin1String("directors_cut") ||
                        e == QLatin1String("unrated") || e == QLatin1String("remastered"))
                        ed = e;
                }
                if (ed.isEmpty() && it.m.meta.edition.isEmpty()) ed = parseEdition(it.m.name);
                edKey = ed.isEmpty() ? QString() : (QLatin1Char('|') + ed);
            }
        }
        QStringList keys;
        // Обложка сборника и запасной постер фильма не являются ключами группировки.
        if (posterOf && kind != QLatin1String("c"))
            if (auto p = posterOf(it)) keys << kind + QStringLiteral("|poster|") + *p + edKey;
        if (!it.groupFallbackKey.isEmpty()) {
            keys << it.groupFallbackKey + edKey;
        } else if (kind == QLatin1String("m")) {
            QString year;
            if (it.m.meta.year) year = QString::number(*it.m.meta.year);
            else if (const AiTitle *ai = it.m.acceptedAi(); ai && ai->year) year = QString::number(*ai->year);
            else if (const auto y = YEAR_IN_NAME.match(it.m.name); y.hasMatch()) year = y.captured(0);
            keys << QStringLiteral("m|") + titleKey(base) + QLatin1Char('|') + year + edKey;
        } else {
            keys << kind + QLatin1Char('|') + titleKey(base) + edKey;
        }
        int group = -1;
        for (const QString &k : keys)
            if (byKey.contains(k)) { group = byKey.value(k); break; }
        if (group < 0) {
            groups << QList<LibraryItem>{it};
            shown << it;
            for (const QString &k : keys) byKey.insert(k, int(groups.size() - 1));
        } else {
            groups[group] << it;
            for (const QString &k : keys)
                if (!byKey.contains(k)) byKey.insert(k, group);
        }
    }
    QHash<qint64, Playable> inferred;
    for (auto &g : groups) {
        if (g.size() <= 1) continue;
        QList<BareRefInfo> info;
        info.reserve(g.size());
        for (const LibraryItem &item : std::as_const(g)) {
            BareRefInfo r;
            r.eligible = item.playable.isSeries() && !isCollection(item.playable, &item.m);
            if (r.eligible) {
                r.tmdbTvId = tmdbTvIdOf(item.m.tid);
                const QString cleaned = cleanTitle(item.m.name);
                if (!isBlank(cleaned)) r.peerKey = titleKey(cleaned);
                if (item.m.meta.authoritative()) {
                    if (!item.m.meta.title.isEmpty()) r.metaTitleKey = titleKey(item.m.meta.title);
                    if (!item.m.meta.original.isEmpty()) r.metaOrigKey = titleKey(item.m.meta.original);
                }
            }
            info << r;
        }
        for (qsizetype i = 0; i < g.size(); ++i) {
            if (!info[i].eligible) continue;
            QStringList ownKeys;
            if (!info[i].metaTitleKey.isEmpty()) ownKeys << info[i].metaTitleKey;
            if (!info[i].metaOrigKey.isEmpty()) ownKeys << info[i].metaOrigKey;
            QStringList refKeys = ownKeys;
            const QString &myTvId = info[i].tmdbTvId;
            for (qsizetype j = 0; j < g.size(); ++j) {
                if (i == j || !info[j].eligible) continue;
                const QString &peerTvId = info[j].tmdbTvId;
                if (!myTvId.isEmpty() && !peerTvId.isEmpty() && myTvId != peerTvId) continue;
                if (!info[j].peerKey.isEmpty()) refKeys << info[j].peerKey;
                if (!info[j].metaTitleKey.isEmpty()) refKeys << info[j].metaTitleKey;
                if (!info[j].metaOrigKey.isEmpty()) refKeys << info[j].metaOrigKey;
            }
            if (const auto s = bareNameSeason(g[i].m, g[i].playable, ownKeys, refKeys)) {
                g[i].playable = withSingleSeason(g[i].playable, *s);
                fillCachedKeys(g[i]);
                inferred.insert(g[i].m.id, g[i].playable);
            }
        }
    }
    if (!inferred.isEmpty()) {
        for (LibraryItem &s : shown) {
            const auto hit = inferred.constFind(s.m.id);
            if (hit != inferred.cend()) {
                s.playable = *hit;
                fillCachedKeys(s);
            }
        }
    }
    QHash<qint64, QList<LibraryItem>> versions;
    for (const auto &g : groups)
        if (g.size() > 1) versions.insert(g.first().m.id, sortVersions(g));
    return {shown, versions};
}

namespace {

bool isSortSpace(uint cp) {
    return cp == 0x20 || cp == 0x09 || cp == 0x0A || cp == 0x0D || cp == 0x0B || cp == 0x0C ||
           cp == 0x00A0 || cp == 0x1680 || (cp >= 0x2000 && cp <= 0x200A) || cp == 0x202F || cp == 0x205F || cp == 0x3000;
}

bool isSortPunct(uint cp) {
    return (cp >= 0x21 && cp <= 0x2F) || (cp >= 0x3A && cp <= 0x40) || (cp >= 0x5B && cp <= 0x60) || (cp >= 0x7B && cp <= 0x7E) ||
           cp == 0x00AB || cp == 0x00BB || cp == 0x00B7 || cp == 0x2013 || cp == 0x2014 || cp == 0x2018 || cp == 0x2019 ||
           cp == 0x201C || cp == 0x201D || cp == 0x201E || cp == 0x2022 || cp == 0x2026;
}

std::pair<int, int> sortCharRank(uint cp) {
    if (isSortSpace(cp)) return {0, 0x20};
    if (isSortPunct(cp)) return {0, int(cp)};
    if (cp >= 0x0400 && cp <= 0x052F) {
        if (cp >= 0x0430 && cp <= 0x0435) return {2, int(cp - 0x0430)};
        if (cp == 0x0451) return {2, 6};
        if (cp >= 0x0436 && cp <= 0x044F) return {2, int(cp - 0x0436 + 7)};
        return {2, 1000 + int(cp)};
    }
    if (cp >= 0x61 && cp <= 0x7A) return {3, int(cp - 0x61)};
    if (cp >= 0x00C0 && cp <= 0x024F && cp != 0x00D7 && cp != 0x00F7) return {3, 1000 + int(cp)};
    return {4, int(cp)};
}

} // namespace

LibraryTitleKey buildLibraryTitleKey(const QString &title) {
    const QString norm = title.normalized(QString::NormalizationForm_C).toLower().normalized(QString::NormalizationForm_C);
    LibraryTitleKey key;
    qsizetype i = 0;
    const qsizetype len = norm.size();
    while (i < len) {
        uint cp = norm.at(i).unicode();
        qsizetype step = 1;
        if (QChar::isHighSurrogate(ushort(cp)) && i + 1 < len && QChar::isLowSurrogate(norm.at(i + 1).unicode())) {
            cp = QChar::surrogateToUcs4(ushort(cp), norm.at(i + 1).unicode());
            step = 2;
        }
        if (cp >= 0x30 && cp <= 0x39) {
            qsizetype j = i + step;
            while (j < len) {
                const ushort c = norm.at(j).unicode();
                if (c < 0x30 || c > 0x39) break;
                ++j;
            }
            QString digits = norm.mid(i, j - i);
            qsizetype nz = 0;
            while (nz < digits.size() && digits.at(nz) == QLatin1Char('0')) ++nz;
            if (nz > 0) digits.remove(0, nz);
            key.tokens.append(LibraryTitleToken{true, 1, 0, digits});
            i = j;
            continue;
        }
        const auto [groupRank, subRank] = sortCharRank(cp);
        key.tokens.append(LibraryTitleToken{false, groupRank, subRank, {}});
        i += step;
    }
    return key;
}

int compareLibraryTitleKeys(const LibraryTitleKey &a, const LibraryTitleKey &b) {
    const qsizetype n = std::min(a.tokens.size(), b.tokens.size());
    for (qsizetype i = 0; i < n; ++i) {
        const auto &x = a.tokens[i];
        const auto &y = b.tokens[i];
        if (x.groupRank != y.groupRank) return x.groupRank - y.groupRank;
        if (x.isNumber && y.isNumber) {
            if (x.digits.size() != y.digits.size()) return int(x.digits.size() - y.digits.size());
            if (const int c = x.digits.compare(y.digits); c != 0) return c;
        } else if (x.subRank != y.subRank) {
            return x.subRank - y.subRank;
        }
    }
    return int(a.tokens.size() - b.tokens.size());
}

int compareLibraryTitles(const QString &a, const QString &b) {
    return compareLibraryTitleKeys(buildLibraryTitleKey(a), buildLibraryTitleKey(b));
}

QList<LibraryItem> canonicalLibraryOrder(QList<LibraryItem> list) {
    std::stable_sort(list.begin(), list.end(), [](const LibraryItem &a, const LibraryItem &b) {
        if (a.m.id != b.m.id) return a.m.id < b.m.id;
        if (const int c = a.m.name.compare(b.m.name); c != 0) return c < 0;
        return a.m.size > b.m.size;
    });
    return list;
}

LibrarySortKey buildLibrarySortKey(const LibraryItem &item, const QList<LibraryItem> &group, const QString &displayTitle) {
    LibrarySortKey key;
    key.stableId = item.m.id;
    key.titleKey = buildLibraryTitleKey(displayTitle);
    const QList<LibraryItem> members = group.isEmpty() ? QList<LibraryItem>{item} : group;
    key.maxVersionId = item.m.id;
    key.maxSize = item.m.size;
    for (const LibraryItem &v : members) {
        if (v.m.addedAt && *v.m.addedAt > 0) {
            if (!key.maxAddedAt || *v.m.addedAt > *key.maxAddedAt) key.maxAddedAt = *v.m.addedAt;
        }
        if (v.m.id > key.maxVersionId) key.maxVersionId = v.m.id;
        if (v.m.size > key.maxSize) key.maxSize = v.m.size;
        if (v.m.favorite) key.anyFavorite = true;
    }
    return key;
}

SortedLibraryResult groupAndSortLibrary(
    const QList<LibraryItem> &filtered,
    LibrarySort sort,
    const std::function<QString(const LibraryItem &)> &titleOf,
    const PosterOf &posterOf,
    VersionGrouping grouping) {
    const QList<LibraryItem> canonical = canonicalLibraryOrder(filtered);
    auto [shown, versions] = groupVersions(canonical, posterOf, grouping);
    std::vector<std::pair<LibrarySortKey, int>> entries;
    entries.reserve(size_t(shown.size()));
    bool hasAddedAt = false;
    for (int i = 0; i < shown.size(); ++i) {
        const LibraryItem &it = shown[i];
        const auto vit = versions.constFind(it.m.id);
        const QList<LibraryItem> grp = (vit != versions.cend() && !vit->isEmpty()) ? *vit : QList<LibraryItem>{it};
        const QString title = titleOf ? titleOf(it) : it.baseTitle;
        LibrarySortKey key = buildLibrarySortKey(it, grp, title);
        if (key.maxAddedAt.has_value()) hasAddedAt = true;
        entries.emplace_back(std::move(key), i);
    }
    std::stable_sort(entries.begin(), entries.end(), [sort](const auto &ea, const auto &eb) {
        const auto &a = ea.first;
        const auto &b = eb.first;
        switch (sort) {
        case LibrarySort::Newest: {
            const bool aHas = a.maxAddedAt.has_value();
            const bool bHas = b.maxAddedAt.has_value();
            if (aHas != bHas) return aHas;
            if (aHas && *a.maxAddedAt != *b.maxAddedAt) return *a.maxAddedAt > *b.maxAddedAt;
            if (!aHas && a.maxVersionId != b.maxVersionId) return a.maxVersionId > b.maxVersionId;
            return a.stableId < b.stableId;
        }
        case LibrarySort::Size:
            if (a.maxSize != b.maxSize) return a.maxSize > b.maxSize;
            return a.stableId < b.stableId;
        case LibrarySort::Favorites:
            if (a.anyFavorite != b.anyFavorite) return a.anyFavorite;
            break;
        case LibrarySort::Title:
            break;
        }
        if (const int c = compareLibraryTitleKeys(a.titleKey, b.titleKey); c != 0) return c < 0;
        return a.stableId < b.stableId;
    });
    QList<LibraryItem> sortedShown;
    sortedShown.reserve(shown.size());
    for (const auto &entry : entries) sortedShown << shown[entry.second];
    return {sortedShown, versions, hasAddedAt};
}

const Episode *SeasonOptions::episodeFor(qint64 id, int episode) const {
    const auto source = sources.constFind(id);
    if (source == sources.cend() || source->items.isEmpty()) return nullptr;
    for (const auto &e : source->items)
        if (e.episode == episode) return &e;
    return &source->items.first();
}

QList<SeasonOptions> seriesSeasons(const QList<LibraryItem> &versions) {
    QList<SeasonOptions> out;
    for (const auto &v : versions) {
        if (!v.playable.isSeries() || isCollection(v.playable, &v.m)) continue;
        for (const auto &s : v.playable.seasons) {
            if (s.items.isEmpty()) continue;
            auto it = std::find_if(out.begin(), out.end(), [&](const auto &o) { return o.number == s.season; });
            if (it == out.end()) {
                out.append(SeasonOptions{s.season, {}, {}});
                it = out.end() - 1;
            }
            if (!it->sources.contains(v.m.id)) it->ids << v.m.id;
            it->sources.insert(v.m.id, s);
        }
    }
    std::sort(out.begin(), out.end(), [](const auto &a, const auto &b) {
        return (a.number == 0 ? INT_MAX : a.number) < (b.number == 0 ? INT_MAX : b.number);
    });
    return out;
}

QList<MFile> subtitlesFor(const Magnet &m, const MFile &video) {
    QList<MFile> subs;
    for (const MFile &f : m.files)
        if (!f.isFolder && f.link && contains(SUB_EXT, f.path)) subs << f;
    if (subs.isEmpty()) return {};
    const QString vPath = norm(video.path);
    const QString vDir = substringBeforeLast(vPath, QLatin1Char('/'), QString());
    const QString vBase = videoBase(video);
    QList<MFile> byName;
    for (const MFile &f : subs)
        if (sameBase(substringAfterLast(norm(f.path), QLatin1Char('/')).toLower(), vBase)) byName << f;
    if (!byName.isEmpty()) return take8(byName);
    if (videosOf(m).size() <= 1) return take8(subs);
    QList<MFile> near;
    for (const MFile &f : subs) {
        const QString d = substringBeforeLast(norm(f.path), QLatin1Char('/'), QString());
        if (d == vDir || (d.startsWith(vDir + QLatin1Char('/')) && substringAfterLast(d, QLatin1Char('/')).toLower().startsWith(QLatin1String("sub"))))
            near << f;
    }
    return take8(near);
}

QList<MFile> externalAudioFor(const Magnet &m, const MFile &video) {
    QList<MFile> audio;
    for (const MFile &f : m.files)
        if (!f.isFolder && f.link && contains(AUDIO_EXT, f.path)) audio << f;
    if (audio.isEmpty()) return {};
    const QString vBase = videoBase(video);
    QList<MFile> byName;
    for (const MFile &f : audio)
        if (sameBase(substringAfterLast(norm(f.path), QLatin1Char('/')).toLower(), vBase)) byName << f;
    if (!byName.isEmpty()) return take8(byName);
    return videosOf(m).size() <= 1 ? take8(audio) : QList<MFile>{};
}

QString watchKey(qint64 magnetId, const MFile &file) { return QString::number(magnetId) + QLatin1Char('|') + file.path; }

namespace {

struct NormalizedMovieId {
    QString reliableId;
    bool isSeriesId = false;
    bool isTmdbMovie = false;
};

const RE &tmdbMovieIdRe() {
    static const RE re = rx(QStringLiteral(R"(^tmdb:movie:[1-9][0-9]{0,15}$)"));
    return re;
}

NormalizedMovieId normalizeMovieId(const QString &raw, bool allowBareCid) {
    const QString s = raw.trimmed();
    if (s.isEmpty()) return {};
    if (s.startsWith(QLatin1String("tmdb:tv:"))) return {{}, true, false};
    if (s.startsWith(QLatin1String("tmdb:movie:"))) {
        return contains(tmdbMovieIdRe(), s) ? NormalizedMovieId{s, false, true} : NormalizedMovieId{};
    }
    if (s.startsWith(QLatin1String("cid:"))) {
        const QString body = s.mid(4).trimmed();
        if (body.isEmpty()) return {};
        if (body.startsWith(QLatin1String("s:"))) return {{}, true, false};
        if (body.startsWith(QLatin1String("raw:")) || body.startsWith(QLatin1String("magnet:"))) return {};
        return {QStringLiteral("cid:") + body, false, false};
    }
    if (s.startsWith(QLatin1String("raw:")) || s.startsWith(QLatin1String("magnet:"))) return {};
    if (!allowBareCid) return {};
    if (s.startsWith(QLatin1String("s:"))) return {{}, true, false};
    return {QStringLiteral("cid:") + s, false, false};
}

std::optional<int> extractPartYear(const MFile &file) {
    if (file.meta.year && *file.meta.year > 0) return file.meta.year;
    if (!isBlank(file.name)) {
        if (const auto y = extractYear(file.name)) return y;
    }
    const QString base = basename(file.path);
    if (!isBlank(base)) {
        if (const auto y = extractYear(base)) return y;
    }
    return std::nullopt;
}

std::optional<int> extractStandaloneYear(const LibraryItem &item, const MFile &file) {
    if (item.m.meta.year && *item.m.meta.year > 0) return item.m.meta.year;
    if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->year && *ai->year > 0) return ai->year;
    if (const auto y = extractYear(item.m.name)) return y;
    if (!isBlank(file.name)) {
        if (const auto y = extractYear(file.name)) return y;
    }
    if (const auto y = extractYear(basename(file.path))) return y;
    return extractYear(file.path);
}

void addTitleKey(QSet<QString> &out, const QString &raw) {
    const QString s = raw.trimmed();
    if (s.isEmpty()) return;
    const QString k = titleKey(s);
    if (!k.isEmpty()) out.insert(k);
}

QSet<QString> collectPartTitleKeys(const MFile &file) {
    QSet<QString> out;
    addTitleKey(out, file.meta.title);
    addTitleKey(out, file.meta.original);
    addTitleKey(out, file.meta.titleRu);
    const QString raw = fileRawName(file);
    if (!isBlank(raw)) {
        const QString withoutExt = replaced(raw, EXT, QString());
        const QString stripped = ifBlank(replaced(stripLeadingGroups(withoutExt), TRACK_PREFIX, QString()).trimmed(), withoutExt);
        const ReleaseName parsed = parseReleaseName(stripped);
        addTitleKey(out, parsed.title);
        for (const QString &alias : parsed.aliases) addTitleKey(out, alias);
        addTitleKey(out, cleanCollectionFilmTitle(raw));
    }
    return out;
}

QSet<QString> collectStandaloneTitleKeys(const LibraryItem &item, const MFile &file) {
    QSet<QString> out;
    addTitleKey(out, item.m.meta.title);
    addTitleKey(out, item.m.meta.original);
    addTitleKey(out, item.m.meta.titleRu);
    if (const AiTitle *ai = item.m.acceptedAi()) {
        addTitleKey(out, ai->base);
        if (ai->original) addTitleKey(out, *ai->original);
    }
    const bool hasAuthoritative = item.m.meta.authoritative() && !item.m.meta.title.isEmpty();
    if (!hasAuthoritative) {
        addTitleKey(out, item.baseTitle);
        const ReleaseName parsed = parseReleaseName(item.m.name);
        addTitleKey(out, parsed.title);
        for (const QString &alias : parsed.aliases) addTitleKey(out, alias);
        const QString fileRaw = fileRawName(file);
        if (!isBlank(fileRaw)) {
            const ReleaseName fParsed = parseReleaseName(fileRaw);
            addTitleKey(out, fParsed.title);
            for (const QString &alias : fParsed.aliases) addTitleKey(out, alias);
        }
    }
    return out;
}

bool isEligibleFilmFile(const LibraryItem &item, const MFile &file) {
    if (!item.m.ready() || file.isFolder || isBlank(file.path)) return false;
    bool owned = false;
    for (const MFile &f : item.m.files) {
        if (!f.isFolder && f.path == file.path) { owned = true; break; }
    }
    if (!owned) return false;
    if (isCollection(item.playable, &item.m)) {
        if (isCollectionBonusFile(file)) return false;
        for (const Episode &ep : collectionFilms(item)) {
            if (!ep.file.isFolder && ep.file.path == file.path) return true;
        }
        return false;
    }
    return item.playable.isMovie() && item.playable.file.path == file.path;
}

struct FilmSourceProfile {
    FilmSource source;
    QString key;
    bool isCollectionPart = false;
    QSet<QString> tmdbMovieIds;
    QSet<QString> reliableIds;
    QString edition;
    std::optional<int> year;
    QSet<QString> titleKeys;
    QSet<QString> titleYears;
};

std::optional<FilmSourceProfile> analyzeFilmSource(const LibraryItem &item, const MFile &file) {
    if (!isEligibleFilmFile(item, file)) return std::nullopt;
    FilmSourceProfile p;
    p.source = FilmSource{item, file};
    p.key = watchKey(item.m.id, file);
    p.isCollectionPart = isCollection(item.playable, &item.m);
    if (p.isCollectionPart) {
        const auto normId = normalizeMovieId(file.tid, false);
        if (normId.isSeriesId) return std::nullopt;
        if (!normId.reliableId.isEmpty()) {
            p.reliableIds.insert(normId.reliableId);
            if (normId.isTmdbMovie) p.tmdbMovieIds.insert(normId.reliableId);
        }
    } else {
        const auto tidNorm = normalizeMovieId(item.m.tid, false);
        if (tidNorm.isSeriesId) return std::nullopt;
        if (!tidNorm.reliableId.isEmpty()) {
            p.reliableIds.insert(tidNorm.reliableId);
            if (tidNorm.isTmdbMovie) p.tmdbMovieIds.insert(tidNorm.reliableId);
        }
        if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->canonicalId) {
            const auto cidNorm = normalizeMovieId(*ai->canonicalId, true);
            if (cidNorm.isSeriesId) return std::nullopt;
            if (!cidNorm.reliableId.isEmpty()) {
                p.reliableIds.insert(cidNorm.reliableId);
                if (cidNorm.isTmdbMovie) p.tmdbMovieIds.insert(cidNorm.reliableId);
            }
        }
    }
    p.year = p.isCollectionPart ? extractPartYear(file) : extractStandaloneYear(item, file);
    p.titleKeys = p.isCollectionPart ? collectPartTitleKeys(file) : collectStandaloneTitleKeys(item, file);
    if (p.year && !p.titleKeys.isEmpty()) {
        const QString suffix = QLatin1Char('|') + QString::number(*p.year);
        for (const QString &tk : std::as_const(p.titleKeys)) p.titleYears.insert(tk + suffix);
    }
    p.edition = effectiveFilmEdition(item, file);
    return p;
}

bool hasTmdbMovieConflict(const FilmSourceProfile &a, const FilmSourceProfile &b) {
    return !a.tmdbMovieIds.isEmpty() && !b.tmdbMovieIds.isEmpty() && a.tmdbMovieIds != b.tmdbMovieIds;
}

bool matchesFilmSourceProfiles(const FilmSourceProfile &target,
                               const FilmSourceProfile &candidate,
                               VersionGrouping grouping,
                               const QSet<QString> &ambiguousTitleYears,
                               bool isLegacyStandalonePair) {
    if (target.key == candidate.key) return true;
    if (hasTmdbMovieConflict(target, candidate)) return false;
    if (grouping == VersionGrouping::SameEdition && target.edition != candidate.edition) return false;
    for (const QString &id : std::as_const(target.reliableIds)) {
        if (candidate.reliableIds.contains(id)) return true;
    }
    if (target.year && candidate.year && *target.year == *candidate.year) {
        for (const QString &ty : std::as_const(target.titleYears)) {
            if (!ambiguousTitleYears.contains(ty) && candidate.titleYears.contains(ty)) return true;
        }
    }
    if (isLegacyStandalonePair && !target.isCollectionPart && !candidate.isCollectionPart) return true;
    return false;
}

} // namespace

QString roomMovieId(const QString &tid, const QString &canonicalId) {
    const auto release = normalizeMovieId(tid, false);
    if (release.isTmdbMovie) return release.reliableId;
    const auto accepted = normalizeMovieId(canonicalId, true);
    if (!accepted.reliableId.isEmpty()) return canonicalId.trimmed();
    return release.reliableId;
}

bool matchesRoomMovieId(const QString &tid, const QString &canonicalId, const QString &roomId) {
    const auto remote = normalizeMovieId(roomId, true);
    if (remote.reliableId.isEmpty()) return false;
    const auto release = normalizeMovieId(tid, false);
    const auto accepted = normalizeMovieId(canonicalId, true);
    if (remote.isTmdbMovie && release.isTmdbMovie) return remote.reliableId == release.reliableId;
    return remote.reliableId == release.reliableId || remote.reliableId == accepted.reliableId;
}

QString normalizeFilmEdition(const QString &raw) {
    const QString s = raw.trimmed().toLower().replace(QChar(u'ё'), QChar(u'е'));
    if (s.isEmpty() || s == QLatin1String("default")) return {};
    const QString parsed = parseEdition(s);
    return parsed.isEmpty() ? s : parsed;
}

QString effectiveFilmEdition(const LibraryItem &item, const MFile &file) {
    if (isCollection(item.playable, &item.m)) {
        if (const QString ed = normalizeFilmEdition(file.meta.edition); !ed.isEmpty()) return ed;
        if (const QString ed = parseEdition(file.name.toLower().replace(QChar(u'ё'), QChar(u'е'))); !ed.isEmpty()) return ed;
        if (const QString ed = parseEdition(file.path.toLower().replace(QChar(u'ё'), QChar(u'е'))); !ed.isEmpty()) return ed;
        if (const QString ed = normalizeFilmEdition(item.m.meta.edition); !ed.isEmpty()) return ed;
        return {};
    }
    if (!item.m.meta.edition.trimmed().isEmpty()) return normalizeFilmEdition(item.m.meta.edition);
    if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->edition && !ai->edition->trimmed().isEmpty())
        return normalizeFilmEdition(*ai->edition);
    return parseEdition(item.m.name.toLower().replace(QChar(u'ё'), QChar(u'е')));
}

struct FilmSourceIndex::Data {
    QList<FilmSourceProfile> profiles;
    QHash<QString, int> byWatchKey;
    QHash<QString, QList<int>> byId;
    QHash<QString, QList<int>> byTitleYear;
    QSet<QString> ambiguousTitleYears;
    QHash<qint64, QSet<qint64>> legacySameEditionByMagnet;
    QHash<qint64, QSet<qint64>> legacyAllEditionsByMagnet;
    QHash<qint64, int> standaloneIndexByMagnet;

    std::optional<int> addCandidate(const LibraryItem &item, const MFile &file,
                                    QHash<QString, QSet<QString>> &tmdbByTitleYear) {
        auto p = analyzeFilmSource(item, file);
        if (!p) return std::nullopt;
        if (const auto hit = byWatchKey.constFind(p->key); hit != byWatchKey.cend()) return *hit;
        const int idx = int(profiles.size());
        byWatchKey.insert(p->key, idx);
        for (const QString &id : std::as_const(p->reliableIds)) byId[id].append(idx);
        for (const QString &ty : std::as_const(p->titleYears)) {
            byTitleYear[ty].append(idx);
            if (!p->tmdbMovieIds.isEmpty()) tmdbByTitleYear[ty].unite(p->tmdbMovieIds);
        }
        profiles.append(std::move(*p));
        return idx;
    }

    static void fillLegacyGroups(const QList<LibraryItem> &standaloneItems,
                                 VersionGrouping grouping,
                                 const PosterOf &posterOf,
                                 QHash<qint64, QSet<qint64>> &out) {
        const auto [_, versionsMap] = groupVersions(standaloneItems, posterOf, grouping);
        for (auto it = versionsMap.cbegin(); it != versionsMap.cend(); ++it) {
            if (it->size() <= 1) continue;
            QSet<qint64> ids;
            for (const LibraryItem &v : *it) ids.insert(v.m.id);
            for (qint64 id : std::as_const(ids)) out.insert(id, ids);
        }
    }

    const QSet<qint64> *legacyGroupOf(qint64 magnetId, VersionGrouping grouping) const {
        const auto &map = grouping == VersionGrouping::SameEdition ? legacySameEditionByMagnet : legacyAllEditionsByMagnet;
        const auto it = map.constFind(magnetId);
        return it == map.cend() ? nullptr : &(*it);
    }
};

FilmSourceIndex::FilmSourceIndex(const QList<LibraryItem> &allItems, const PosterOf &posterOf)
    : d(std::make_unique<Data>()) {
    QHash<QString, QSet<QString>> tmdbByTitleYear;
    for (const LibraryItem &item : allItems) {
        if (!item.m.ready()) continue;
        if (isCollection(item.playable, &item.m)) {
            for (const Episode &ep : collectionFilms(item)) {
                d->addCandidate(item, ep.file, tmdbByTitleYear);
            }
        } else if (item.playable.isMovie()) {
            if (const auto idx = d->addCandidate(item, item.playable.file, tmdbByTitleYear)) {
                d->standaloneIndexByMagnet.insert(item.m.id, *idx);
            }
        }
    }
    for (auto it = tmdbByTitleYear.cbegin(); it != tmdbByTitleYear.cend(); ++it) {
        if (it->size() >= 2) d->ambiguousTitleYears.insert(it.key());
    }
    if (!d->standaloneIndexByMagnet.isEmpty()) {
        QList<LibraryItem> standaloneItems;
        for (const LibraryItem &item : allItems) {
            if (d->standaloneIndexByMagnet.contains(item.m.id)) standaloneItems << item;
        }
        Data::fillLegacyGroups(standaloneItems, VersionGrouping::SameEdition, posterOf, d->legacySameEditionByMagnet);
        Data::fillLegacyGroups(standaloneItems, VersionGrouping::AllMovieEditions, posterOf, d->legacyAllEditionsByMagnet);
    }
}

FilmSourceIndex::~FilmSourceIndex() = default;
FilmSourceIndex::FilmSourceIndex(FilmSourceIndex &&) noexcept = default;
FilmSourceIndex &FilmSourceIndex::operator=(FilmSourceIndex &&) noexcept = default;

bool FilmSourceIndex::matches(const LibraryItem &targetItem, const MFile &targetFile,
                              const LibraryItem &candidateItem, const MFile &candidateFile,
                              VersionGrouping grouping) const {
    const auto target = analyzeFilmSource(targetItem, targetFile);
    const auto candidate = analyzeFilmSource(candidateItem, candidateFile);
    if (!target || !candidate) return false;
    bool legacyPair = false;
    if (!target->isCollectionPart && !candidate->isCollectionPart) {
        if (const auto *grp = d->legacyGroupOf(targetItem.m.id, grouping)) {
            legacyPair = grp->contains(candidateItem.m.id);
        }
    }
    return matchesFilmSourceProfiles(*target, *candidate, grouping, d->ambiguousTitleYears, legacyPair);
}

QList<FilmSource> FilmSourceIndex::find(const LibraryItem &targetItem, const MFile &targetFile,
                                        VersionGrouping grouping) const {
    std::optional<FilmSourceProfile> targetOpt;
    const QString targetKey = watchKey(targetItem.m.id, targetFile);
    const FilmSourceProfile *targetPtr = nullptr;
    if (const auto hit = d->byWatchKey.constFind(targetKey); hit != d->byWatchKey.cend()) {
        targetPtr = &d->profiles[*hit];
    } else {
        targetOpt = analyzeFilmSource(targetItem, targetFile);
        if (!targetOpt) return {};
        targetPtr = &*targetOpt;
    }
    const FilmSourceProfile &target = *targetPtr;

    QSet<QString> seenKeys;
    QList<FilmSource> result;
    seenKeys.insert(target.key);
    result.append(target.source);

    QList<int> candidateIndices;
    QSet<int> seenIndices;
    auto addIdx = [&](int idx) {
        if (!seenIndices.contains(idx)) {
            seenIndices.insert(idx);
            candidateIndices.append(idx);
        }
    };
    for (const QString &id : std::as_const(target.reliableIds)) {
        if (const auto it = d->byId.constFind(id); it != d->byId.cend()) {
            for (int idx : *it) addIdx(idx);
        }
    }
    for (const QString &ty : std::as_const(target.titleYears)) {
        if (d->ambiguousTitleYears.contains(ty)) continue;
        if (const auto it = d->byTitleYear.constFind(ty); it != d->byTitleYear.cend()) {
            for (int idx : *it) addIdx(idx);
        }
    }
    const QSet<qint64> *legacyIds = target.isCollectionPart ? nullptr : d->legacyGroupOf(targetItem.m.id, grouping);
    if (legacyIds) {
        for (qint64 id : *legacyIds) {
            if (const auto it = d->standaloneIndexByMagnet.constFind(id); it != d->standaloneIndexByMagnet.cend()) {
                addIdx(*it);
            }
        }
    }

    for (int idx : std::as_const(candidateIndices)) {
        const FilmSourceProfile &cand = d->profiles[idx];
        if (seenKeys.contains(cand.key)) continue;
        const bool isLegacyPair = !target.isCollectionPart && !cand.isCollectionPart &&
                                  legacyIds && legacyIds->contains(cand.source.item.m.id);
        if (matchesFilmSourceProfiles(target, cand, grouping, d->ambiguousTitleYears, isLegacyPair)) {
            seenKeys.insert(cand.key);
            result.append(cand.source);
        }
    }
    return result;
}

std::optional<FilmSource> FilmSourceIndex::sourceForKey(const QString &key) const {
    const auto hit = d->byWatchKey.constFind(key);
    return hit == d->byWatchKey.cend() ? std::nullopt : std::optional<FilmSource>(d->profiles[*hit].source);
}

bool FilmSourceIndex::isTitleYearAmbiguous(const QString &title, int year) const {
    return d->ambiguousTitleYears.contains(titleKey(title) + QLatin1Char('|') + QString::number(year));
}

int FilmSourceIndex::candidateCount() const {
    return int(d->profiles.size());
}

QList<FilmSource> findFilmSources(const QList<LibraryItem> &allItems,
                                  const LibraryItem &targetItem,
                                  const MFile &targetFile,
                                  VersionGrouping grouping,
                                  const PosterOf &posterOf) {
    return FilmSourceIndex(allItems, posterOf).find(targetItem, targetFile, grouping);
}

} // namespace suslik::core
