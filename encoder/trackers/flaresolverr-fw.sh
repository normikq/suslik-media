#!/bin/sh
# suslik-flaresolverr-fw — FlareSolverr не ходит в локальные сети (docs/AI-ORDER.md §6.3).
#   suslik-flaresolverr-fw start|stop <подсеть контейнера>
# Правила в цепочке DOCKER-USER (её Docker не сбрасывает и проверяет первой для трафика контейнеров) и одно в INPUT
# (новые соединения из контейнера к самому воркеру):
# из подсети FlareSolverr запрещены 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10 (домашняя сеть, роутер, CGNAT).
# 198.18.0.0/15 не трогаем: через неё роутер отдаёт адреса трекеров (fake-ip прокси). Ответы на входящие (порт 8191
# с хоста) проходят по ESTABLISHED. Повторный start ничего не дублирует (iptables -C), stop снимает только свои правила.
set -eu
action=${1:-}; net=${2:-}
case "$net" in */*) ;; *) echo "использование: $0 start|stop <подсеть>" >&2; exit 2 ;; esac
TAG="suslik-flaresolverr"
BLOCK="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10"

rule_est() { echo "-s $net -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment $TAG -j RETURN"; }
rule_drop() { echo "-s $net -d $1 -m comment --comment $TAG -j DROP"; }
# К самому воркеру (его адресу в сети Docker, LAN-адресу, SSH и прочим службам на 0.0.0.0) пакеты из контейнера
# идут цепочкой INPUT, а DOCKER-USER вызывается только из FORWARD. Новые соединения из подсети FlareSolverr к хосту
# запрещены; ответы на запросы хоста к контейнеру (порт 8191) — ESTABLISHED, они проходят.
rule_input() { echo "-s $net -m conntrack ! --ctstate ESTABLISHED,RELATED -m comment --comment $TAG -j DROP"; }

case "$action" in
  start)
    iptables -N DOCKER-USER 2>/dev/null || true
    # порядок: сначала DROP (вставляются в начало), потом ESTABLISHED — он окажется выше них
    for d in $BLOCK; do
      # shellcheck disable=SC2046
      iptables -C DOCKER-USER $(rule_drop "$d") 2>/dev/null || iptables -I DOCKER-USER $(rule_drop "$d")
    done
    # shellcheck disable=SC2046
    if iptables -C DOCKER-USER $(rule_est) 2>/dev/null; then
      iptables -D DOCKER-USER $(rule_est)
    fi
    # shellcheck disable=SC2046
    iptables -I DOCKER-USER $(rule_est)
    # shellcheck disable=SC2046
    iptables -C INPUT $(rule_input) 2>/dev/null || iptables -I INPUT $(rule_input)
    ;;
  stop)
    # shellcheck disable=SC2046
    while iptables -C INPUT $(rule_input) 2>/dev/null; do iptables -D INPUT $(rule_input); done
    # shellcheck disable=SC2046
    while iptables -C DOCKER-USER $(rule_est) 2>/dev/null; do iptables -D DOCKER-USER $(rule_est); done
    for d in $BLOCK; do
      # shellcheck disable=SC2046
      while iptables -C DOCKER-USER $(rule_drop "$d") 2>/dev/null; do iptables -D DOCKER-USER $(rule_drop "$d"); done
    done
    ;;
  *) echo "использование: $0 start|stop <подсеть>" >&2; exit 2 ;;
esac
