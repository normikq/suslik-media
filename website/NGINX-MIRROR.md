# Видео через nginx (разгрузка Node)

Сейчас каждый байт фильма проходит через Node. На одном ядре во время просмотра это основная нагрузка:
сайт, библиотека и поиск начинают тормозить, а перемотка отвечает медленнее.

После настройки Node только проверяет подпись ссылки и узнаёт у AllDebrid прямой адрес файла. Сами байты nginx
забирает с файл-хоста и отдаёт плееру. Видео по-прежнему идёт **через ваш VPS**, так что обход блокировок не меняется.

## 1. Настройте проверку назначения и внутренний маршрут

При переходе со старого формата сначала отключите MIRROR_ACCEL и перезапустите Node.
Удалите прежний маршрут с произвольным именем хоста. Включайте ускорение после обновления обеих сторон.
Node отбрасывает внутренние адреса из DNS и передаёт один проверенный IPv4. nginx обращается
к этому IP по HTTPS на порту 443 без повторного DNS. Для IPv6 и нестандартного порта поток ведёт Node.

В блок http добавьте проверку адреса назначения. geo использует 255.255.255.255 для некорректного IP.

```nginx
map $uri $mirror_ip {
    default 255.255.255.255;
    ~^/_alld/v2/([0-9.]+)/ $1;
}
geo $mirror_ip $mirror_blocked {
    default 0;
    0.0.0.0/8 1;
    10.0.0.0/8 1;
    100.64.0.0/10 1;
    127.0.0.0/8 1;
    169.254.0.0/16 1;
    172.16.0.0/12 1;
    192.168.0.0/16 1;
    198.18.0.0/15 1;
    224.0.0.0/3 1;
}
log_format suslik_safe '$remote_addr $request_method $status $body_bytes_sent $request_time';
```

В блоке server замените прежнюю настройку журналов и добавьте маршруты ниже. Формат исключает
путь, параметры, Referer и строку запроса, включая ошибки до внутреннего перехода. Штатный error_log
может включать полный адрес. Здесь он отключён для виртуального сервера, поэтому для диагностики
используйте коды ответов и MIRROR_DEBUG. Уберите переопределения журналов в дочерних location,
проверьте также внешний балансировщик. В публичном location для Node сбрасывайте
`proxy_set_header X-Mirror-Retry "";`.

```nginx
    access_log /var/log/nginx/suslik-access.log suslik_safe;
    error_log /dev/null;

    location ~ ^/_alld/v2/[0-9.]+/(?<alld_host>[a-zA-Z0-9.-]+)/(?<alld_path>.*)$ {
        internal;
        if ($mirror_blocked) { return 444; }
        proxy_pass https://$mirror_ip/$alld_path$is_args$args;
        proxy_ignore_headers X-Accel-Redirect;
        proxy_pass_request_headers off;
        proxy_set_header Range $http_range;
        proxy_set_header If-Range $http_if_range;
        proxy_http_version 1.1;
        proxy_set_header Host $alld_host;
        proxy_set_header Connection "";
        proxy_set_header Cookie "";                 # куки сайта файл-хосту не нужны
        proxy_set_header Authorization "";
        proxy_ssl_server_name on;
        proxy_ssl_name $alld_host;
        proxy_ssl_verify on;                        # проверять сертификат файл-хоста
        proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
        proxy_ssl_verify_depth 3;
        # Читать файл-хост крупными кусками в память (до 4 МБ на поток), без записи на диск: меньше системных вызовов
        # на одном ядре, файл-хост не ждёт медленного клиента. (С proxy_buffering off nginx читает по 4–8 КБ.)
        proxy_buffering on;
        proxy_buffer_size 64k;
        proxy_buffers 32 128k;
        proxy_busy_buffers_size 512k;
        proxy_max_temp_file_size 0;
        proxy_read_timeout 30s;                     # файл-хост замолчал — плеер переподключится
        proxy_connect_timeout 10s;
        proxy_hide_header Set-Cookie;
        proxy_hide_header Content-Disposition;      # имя файла ставит Node; второй заголовок от файл-хоста (attachment) ломает открытие в Firefox (NS_ERROR_CORRUPTED_CONTENT)
        add_header X-Content-Type-Options nosniff always;
        add_header Content-Security-Policy "sandbox; default-src 'none'" always;   # .html из раздачи не выполняется как страница сайта
        # Ссылка устарела / хост ответил ошибкой — Node получит её заново и отдаст поток сам
        proxy_intercept_errors on;
        error_page 400 403 404 410 500 502 503 504 = @suslik_mirror_retry;
    }
    location @suslik_mirror_retry {
        internal;
        proxy_ignore_headers X-Accel-Redirect;
        proxy_pass http://127.0.0.1:3000$request_uri;   # порт Node (PORT в .env), обычно 3000
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Mirror-Retry 1;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
```

Если Node у вас на другом порту, замените `3000` на свой.

> Файл CA в примере указан для Debian/Ubuntu. Проверьте воспроизведение фильма с пробелами и кириллицей в имени.

> Если сайт открыт по пути `/media/` и nginx отдаёт Node весь сайт через `location /media/ { proxy_pass ...; }`,
> ничего больше менять не нужно: адрес `/_alld/...` внутренний, его вызывает сам nginx.
> Для удобной работы ссылки связки устройств (`https://домен/link` с экрана ТВ/ПК) добавьте в nginx редирект:
> ```nginx
> location = /link {
>     return 302 /media/link$is_args$args;
> }
> ```

> Если **весь сервер** под путём (`https://домен/suslik/…`, nginx передаёт Node `X-Forwarded-Prefix /suslik`):
> в `@suslik_mirror_retry` нельзя `$request_uri` — в нём `/suslik`, а Node ждёт `/api/…`. Нужен
> `map $request_uri $suslik_uri { ~^/suslik(?<rest>/.*)$ $rest; default $request_uri; }` (вне `server`) и
> `proxy_pass http://127.0.0.1:3000$suslik_uri;`. Блок `/_alld/` остаётся от корня. Подробно: `docs/MIGRATION.md` §4.

Проверьте и примените:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

## 2. Включите режим в Node

В `website/.env` добавьте строку:

```
MIRROR_ACCEL=1
```

Затем перезапустите Node (`pm2 restart …` или `systemctl restart …`, как у вас заведено).

## 3. Проверка

При запуске Node пишет в лог строку `Видео через nginx (MIRROR_ACCEL) включено`.
Откройте любой фильм в приложении. Если он играет и перематывается, всё работает: без настроенного nginx видео
просто не запустилось бы.

Если что-то не так, уберите `MIRROR_ACCEL=1` и перезапустите Node: всё вернётся как было.
nginx-блоки можно не удалять, без этой строки они не используются.

## 4. Держать соединения дольше (лаги на мобильном интернете)

Приложение качает фильм рывками: примерно раз в полторы минуты оно запрашивает следующий кусок. По умолчанию nginx
закрывает простаивающее соединение через 75 секунд, то есть к следующему рывку оно уже закрыто. Тогда телефон каждый
раз заново устанавливает TCP и TLS, а на 4G это 0,3–1 секунды до первого байта, иногда больше. Если держать
соединение 3 минуты, следующий рывок начнётся сразу. Батарее это не вредит: пустое соединение радио не будит.

Заодно nginx будет держать открытыми соединения к Node и не будет открывать новое на каждый запрос (меньше работы на одном ядре).

**Вне** блока `server { ... }` (в начале того же файла) добавьте:

```nginx
upstream suslik_node {
    server 127.0.0.1:3000;      # порт Node (PORT в .env)
    keepalive 16;
}
```

**Внутри** блока `server { ... }` с `listen 443` добавьте:

```nginx
    keepalive_timeout 180s;
    keepalive_requests 10000;
```

В `location`, который передаёт сайт в Node, и в `@suslik_mirror_retry` замените `proxy_pass http://127.0.0.1:3000`
на `proxy_pass http://suslik_node`. Если в этих блоках ещё нет следующих строк, добавьте их:

```nginx
        proxy_http_version 1.1;
        proxy_set_header Connection "";
```

(`$request_uri` в `@suslik_mirror_retry` оставьте: `proxy_pass http://suslik_node$request_uri;`.)

Проверьте и примените: `sudo nginx -t && sudo systemctl reload nginx`. HTTP/2 не включайте: он конфликтует с Xray на этом сервере.

**Как увидеть эффект.** В журнале плеера (бета 2.0.0.1) у каждого рывка есть строка
`reserve: burst at … · answer N ms, first data M ms`. До настройки `answer` на 4G обычно 500–1500 мс, после —
примерно время одного пинга (100–200 мс).
