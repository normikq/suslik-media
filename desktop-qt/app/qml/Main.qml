import QtQuick
import QtQuick.Window
import Suslik.Native

// Окно приложения (Main.kt): вход или боковая панель и страницы; страницы остаются живыми — возврат мгновенный.
Window {
    id: win
    width: 1280; height: 860
    minimumWidth: 1005; minimumHeight: 685   // меньше не помещаются заголовок и вкладки
    visible: false   // показывает main.cpp, когда системная полоса заголовка уже убрана
    color: Theme.night
    title: Ui.tx("app.app_mediateka", { app: Ui.diag ? "Suslik Debug" : "Suslik Media" })

    property int tab: 0
    property int prevTab: 0
    function select(t) {
        if (t !== tab) {
            prevTab = tab
            tab = t
            if (t === 0 || t === 1) lib.refresh()
        }
    }

    onTabChanged: trimTimer.restart()
    Timer {
        id: trimTimer
        interval: 500
        repeat: false
        onTriggered: Ui.trimMemory()
    }

    // Когда приложение свёрнуто > 30 секунд: выгрузка страниц процесса в ОС
    readonly property bool isMinimized: win.visibility === Window.Minimized
    DownloadsModel {
        id: downloadQueue
        library: lib
        active: win.tab === 5 && !win.isMinimized
    }
    onIsMinimizedChanged: {
        if (isMinimized) minimizeTimer.restart(); else minimizeTimer.stop()
    }
    Timer {
        id: minimizeTimer
        interval: 30000
        repeat: false
        onTriggered: if (win.isMinimized) Ui.unloadMemory()
    }

    Backdrop { anchors.fill: parent }

    // развёрнутое окно Windows заходит за верх экрана на толщину рамки: содержимое опускается на столько же
    readonly property real inset: windowMode.topInset

    // вход ↔ медиатека: плавная смена
    LoginView {
        anchors.fill: parent
        anchors.topMargin: win.inset
        opacity: lib.authenticated === 0 ? 1 : 0
        visible: opacity > 0
        Behavior on opacity { NumberAnimation { duration: 420; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
    }

    Item {
        id: shell
        anchors.fill: parent
        anchors.topMargin: win.inset
        opacity: lib.authenticated === 0 ? 0 : 1
        // под открытым плеером медиатеку не рисуем (при закрытии или внутриоконном PiP она снова на месте)
        visible: opacity > 0 && (win.playerPresence < 1 || win.playerLeaving || win.playerPip || win.pipMorph > 0 || win.pipClosing)
        Behavior on opacity { NumberAnimation { duration: 420; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }

        // Main.kt: пока плеер на экране, медиатека отступает (меньше и бледнее) и выходит вперёд при возврате;
        // в упрощённых анимациях просто стоит, пока плеер её не закроет
        Item {
            id: libLayer
            anchors.fill: parent
            readonly property real p: win.playerPresence
            scale: Theme.simple ? 1 : 0.93 + 0.07 * (1 - p)
            opacity: Theme.simple ? (p >= 1 ? 0 : 1) : Math.max(0, Math.min(1, 1 - p * 1.15))

            Sidebar {
                id: sidebar
                height: parent.height
                tab: win.tab
                downloadCount: downloadQueue.count
                onSelect: (t) => win.select(t)
                onChooseCategory: (c) => { if (win.tab === 1) minePage.category = c; else libraryPage.category = c }
                onSettings: settingsSheet.open = true
                onRecapRequested: recapSheet.open = true
                onLogout: {
                    player.close()
                    lib.logout()
                }
            }

            Item {
                id: pages
                // сверху — место под свой заголовок окна (TitleBar): прокрутка страниц не заходит под кнопки окна
                anchors { left: sidebar.right; right: parent.right; top: parent.top; topMargin: titleBar.visible ? titleBar.height : 0; bottom: parent.bottom }
                clip: true
                Page { index: 0; LibraryView { id: libraryPage; anchors.fill: parent; mine: false; onVersionsRequested: (t, ids) => dialogs.versions(model, t, ids); onPlayRequested: (id, p) => dialogs.play_(id, p); onFlyTo: (tab, r, p) => flight.launch(tab, r, p); onTogetherRequested: (id, p) => dialogs.watchTogether(id, p); onDiscoverRequested: { win.select(2); searchPage.openAi("") } } }
                Page { index: 1; LibraryView { id: minePage; anchors.fill: parent; mine: true; onEntryRequested: entry => dialogs.openWatchEntry(entry); onFindRequested: title => { win.select(2); searchPage.search(title) }; onVersionsRequested: (t, ids) => dialogs.versions(model, t, ids); onPlayRequested: (id, p) => dialogs.play_(id, p); onFlyTo: (tab, r, p) => flight.launch(tab, r, p); onDiscoverRequested: { win.select(2); searchPage.openAi("") } } }
                Page {
                    index: 2
                    SearchView {
                        id: searchPage; anchors.fill: parent; active: win.tab === 2
                        onPlayRequested: (id, p) => dialogs.play_(id, p)
                        onAlternativeAdded: win.select(5)
                        onDownloadAccepted: (id, name) => downloadQueue.track(id, name)
                        onDownloadStatusReceived: (id, status) => downloadQueue.observe(id, status)
                    }
                }
                Page { index: 4; TogetherView { anchors.fill: parent; onLibrary: win.select(0); onPlayRequested: (id, path) => dialogs.play_(id, path); onWatchTogether: partyFollow.joinCurrent() } }
                Page {
                    index: 3
                    AddView {
                        id: addPage; anchors.fill: parent; active: win.tab === 3
                        onPreviewRequested: (video, a, offset, title) => { if (party.guest) dialogs.say(Ui.tx("party.svoy_film_gostyu")); else player.startPreview(video, a, offset, title) }
                        onDownloadAccepted: (id, name) => downloadQueue.track(id, name)
                        onDownloadStatusReceived: (id, status) => downloadQueue.observe(id, status)
                    }
                }
                Page {
                    index: 5
                    DownloadsView {
                        anchors.fill: parent
                        downloads: downloadQueue
                        onAlternativeRequested: (id, title, year) => {
                            win.select(2)
                            searchPage.findAlternative(id, title, year)
                        }
                        onError: message => dialogs.say(message)
                    }
                }
            }
        }
    }

    // страницы скользят в сторону вкладки, старая сначала гаснет (без вспышек и рывков)
    component Page: Item {
        id: pg
        property int index
        readonly property bool current: win.tab === index
        width: pages.width; height: pages.height
        visible: false
        opacity: 0
        Component.onCompleted: if (current) { visible = true; opacity = 1 }
        onCurrentChanged: {
            const dir = win.tab > win.prevTab ? 1 : -1
            anim.stop()
            if (current) {
                visible = true
                x = Theme.simple ? 0 : dir * width / 14
                anim.toX = 0; anim.toOpacity = 1; anim.fadeMs = 320; anim.delayMs = 70
            } else {
                anim.toX = Theme.simple ? 0 : -dir * width / 14; anim.toOpacity = 0; anim.fadeMs = 180; anim.delayMs = 0
            }
            anim.start()
        }
        ParallelAnimation {
            id: anim
            property real toX; property real toOpacity; property int fadeMs; property int delayMs
            NumberAnimation { target: pg; property: "x"; to: anim.toX; duration: Theme.simple ? 0 : 460; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease }
            SequentialAnimation {
                PauseAnimation { duration: Theme.simple ? 0 : anim.delayMs }
                NumberAnimation { target: pg; property: "opacity"; to: anim.toOpacity; duration: Theme.simple ? 0 : anim.fadeMs }
            }
            onFinished: if (!pg.current) pg.visible = false
        }
    }

    FavFlight { id: flight; anchors.fill: parent; sidebar: sidebar }
    PartyFollow { id: partyFollow; anchors.fill: parent; z: 85 }
    Connections {
        target: party
        function onRoomLinkOpened() { win.select(4) }
    }
    Dialogs {
        id: dialogs
        z: 55
        anchors.fill: parent
        onShowRoom: win.select(4)
        defaultPage: win.tab === 1 ? minePage.model : libraryPage.model
        onFindRequested: title => { win.select(2); searchPage.search(title) }
    }
    RateToast {
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 24
        z: 80
        visible: (!player.open || win.playerPip) && !!ratingsModel.prompt.tid
    }
    SettingsSheet { id: settingsSheet; z: 52; anchors.fill: parent }
    RecapSheet { id: recapSheet; z: 52; anchors.fill: parent }
    WhatsNew { id: releases; z: 52; anchors.fill: parent }
    // Экран плеера: вылет из постера, отлёт обратно и сворачивание во внутриоконный PiP с прилипанием к углам.
    // playerPresence: 0 — медиатека на месте, 1 — полноразмерный плеер.
    property real playerPresence: 0
    property bool playerLeaving: false
    property bool playerPip: false
    property bool pipClosing: false
    property real pipMorph: 0         // 0 — полный плеер, 1 — прямоугольник PiP
    property real pipFade: 1          // затухание карточки PiP при полном закрытии
    property int pipCorner: 3         // 0: TL, 1: TR, 2: BL, 3: BR (по умолчанию нижний правый)
    property bool pipDragging: false
    property bool pipSnapAnimate: false
    property real pipDragStartX: 0
    property real pipDragStartY: 0
    property real pipPressX: 0
    property real pipPressY: 0
    readonly property real pipMargin: 16
    readonly property real pipW: 360
    readonly property real pipAspect: {
        const w = player.engine.videoWidth
        const h = player.engine.videoHeight
        const raw = player.crop219 ? (21.0 / 9.0) : (w > 0 && h > 0 ? w / h : 16.0 / 9.0)
        return Math.max(0.5, Math.min(2.5, raw))
    }
    readonly property real pipH: Math.min(260, Math.round(pipW / pipAspect))
    readonly property real pipMinX: pipMargin
    readonly property real pipMaxX: Math.max(pipMinX, win.width - pipW - pipMargin)
    readonly property real pipMinY: win.inset + (titleBar.visible ? titleBar.height : 0) + pipMargin
    readonly property real pipMaxY: Math.max(pipMinY, win.height - pipH - pipMargin)
    property real pipX: 0
    property real pipY: 0
    Behavior on pipX {
        enabled: !win.pipDragging && !Theme.simple && win.pipSnapAnimate
        NumberAnimation { duration: 240; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease }
    }
    Behavior on pipY {
        enabled: !win.pipDragging && !Theme.simple && win.pipSnapAnimate
        NumberAnimation { duration: 240; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease }
    }
    function pipCornerX(c) { return (c === 1 || c === 3) ? win.pipMaxX : win.pipMinX }
    function pipCornerY(c) { return (c === 2 || c === 3) ? win.pipMaxY : win.pipMinY }
    function snapPipToCorner(animate) {
        win.pipSnapAnimate = !!animate && !Theme.simple
        win.pipX = win.pipCornerX(win.pipCorner)
        win.pipY = win.pipCornerY(win.pipCorner)
    }
    onPipMinXChanged: if (!win.pipDragging) win.snapPipToCorner(false)
    onPipMaxXChanged: if (!win.pipDragging) win.snapPipToCorner(false)
    onPipMinYChanged: if (!win.pipDragging) win.snapPipToCorner(false)
    onPipMaxYChanged: if (!win.pipDragging) win.snapPipToCorner(false)
    Component.onCompleted: win.snapPipToCorner(false)

    function enterPip() {
        if (!player.open || player.closing || win.playerPip) return
        presenceAnim.stop(); pipAnim.stop(); pipCloseAnim.stop()
        win.playerLeaving = false
        win.pipClosing = false
        win.pipFade = 1
        win.pipDragging = false
        win.snapPipToCorner(false)
        win.playerPip = true
        if (Theme.simple) {
            win.pipMorph = 1
            win.playerPresence = 0
        } else {
            pipAnim.from = win.pipMorph
            pipAnim.to = 1
            pipAnim.duration = 360
            pipAnim.start()
            presenceAnim.from = win.playerPresence
            presenceAnim.to = 0
            presenceAnim.duration = 360
            presenceAnim.start()
        }
    }
    function exitPip() {
        if (!win.playerPip && win.pipMorph === 0 && !win.pipClosing) return
        presenceAnim.stop(); pipAnim.stop(); pipCloseAnim.stop()
        win.playerLeaving = false
        win.pipClosing = false
        win.pipFade = 1
        win.pipDragging = false
        win.playerPip = false
        if (Theme.simple) {
            win.pipMorph = 0
            win.playerPresence = 1
            if (playerLoader.item) playerLoader.item.restoreFocus()
        } else {
            pipAnim.from = win.pipMorph
            pipAnim.to = 0
            pipAnim.duration = 340
            pipAnim.start()
            presenceAnim.from = win.playerPresence
            presenceAnim.to = 1
            presenceAnim.duration = 340
            presenceAnim.start()
        }
    }
    function popOutToMini() {
        presenceAnim.stop(); pipAnim.stop(); pipCloseAnim.stop()
        win.playerLeaving = false
        win.pipClosing = false
        win.pipFade = 1
        win.pipDragging = false
        win.playerPip = false
        win.pipMorph = 0
        win.playerPresence = 1
        if (playerLoader.item) playerLoader.item.setMini(true)
    }
    function startPipClose() {
        if (win.pipClosing) return
        windowMode.reset()
        presenceAnim.stop(); pipAnim.stop(); pipCloseAnim.stop()
        win.playerLeaving = false
        win.pipDragging = false
        win.playerPip = false
        win.pipClosing = true
        win.pipFade = 1
        if (Theme.simple) {
            win.pipFade = 0
            win.finishPipClose()
        } else {
            pipCloseAnim.from = 1
            pipCloseAnim.to = 0
            pipCloseAnim.duration = 180
            pipCloseAnim.start()
        }
    }
    function finishPipClose() {
        win.pipClosing = false
        win.pipMorph = 0
        win.pipFade = 1
        win.playerPresence = 0
        if (player.closing) player.finishClose()
        Ui.trimMemory()
    }
    function beginPipDrag(sx, sy) {
        if (!win.playerPip) return
        win.pipSnapAnimate = false
        win.pipDragging = true
        win.pipDragStartX = win.pipX
        win.pipDragStartY = win.pipY
        win.pipPressX = sx
        win.pipPressY = sy
    }
    function movePipDrag(sx, sy) {
        if (!win.pipDragging) return
        const nx = win.pipDragStartX + (sx - win.pipPressX)
        const ny = win.pipDragStartY + (sy - win.pipPressY)
        win.pipX = Math.max(win.pipMinX, Math.min(win.pipMaxX, nx))
        win.pipY = Math.max(win.pipMinY, Math.min(win.pipMaxY, ny))
    }
    function endPipDrag() {
        if (!win.pipDragging) return
        const cx = win.pipX + win.pipW * 0.5
        const cy = win.pipY + win.pipH * 0.5
        const midX = (win.pipMinX + win.pipMaxX + win.pipW) * 0.5
        const midY = (win.pipMinY + win.pipMaxY + win.pipH) * 0.5
        win.pipCorner = (cy >= midY ? 2 : 0) + (cx >= midX ? 1 : 0)
        win.pipDragging = false
        win.snapPipToCorner(true)
    }

    property var playerFilm: 0        // фильм, чей постер ищем
    property var playerFrom: null     // где был постер в момент открытия (медиатека ещё не отступила)
    property var playerHome: null     // куда улетать: читается на каждом кадре закрытия, последнее найденное держится

    Connections {
        target: player
        function onSessionStarted() {
            win.playerFilm = player.magnetId
            win.playerHome = null
            if (win.playerPip || win.pipMorph > 0 || win.pipClosing) {
                if (win.playerPip || win.pipClosing || !pipAnim.running || pipAnim.to !== 0)
                    win.exitPip()
            }
        }
        function onOpenChanged() {
            if (player.open && !player.closing) {
                if (win.playerPip || win.pipMorph > 0 || win.pipClosing) {
                    win.playerFilm = player.magnetId
                    win.playerHome = null
                    if (win.playerPip || win.pipClosing || !pipAnim.running || pipAnim.to !== 0)
                        win.exitPip()
                    return
                }
                win.playerLeaving = false
                win.playerHome = null
                win.playerFilm = player.magnetId
                win.playerFrom = Theme.target(win.playerFilm)
                presenceAnim.stop()
                if (Theme.simple) {
                    win.playerPresence = 1
                    Ui.trimMemory(); Ui.dropPosterCache()
                } else {
                    presenceAnim.from = win.playerPresence
                    presenceAnim.to = 1
                    presenceAnim.duration = 560
                    presenceAnim.start()
                }
            } else if (player.closing && (win.playerPip || win.pipMorph > 0)) {
                win.startPipClose()
            } else if (player.closing && !win.playerLeaving && !win.pipClosing) {
                windowMode.reset()            // закрытие не из плеера (ведущий закрыл фильм): мини-режим/полный экран снять
                win.playerLeaving = true      // медиатека снова видна: её постеры можно найти
                win.playerHome = Theme.target(win.playerFilm)
                presenceAnim.stop()
                presenceAnim.from = win.playerPresence
                presenceAnim.to = 0
                presenceAnim.duration = 600
                presenceAnim.start()
            } else if (!player.open && !player.closing && (win.pipClosing || win.playerPip)) {
                pipCloseAnim.stop(); pipAnim.stop()
                win.pipClosing = false
                win.playerPip = false
                win.pipMorph = 0
                win.pipFade = 1
            }
        }
    }
    // постер ищется заново на каждом кадре: медиатека ещё выходит вперёд, ряд «Продолжить» мог переставиться,
    // окно возвращается из полного экрана; кадр, где его не нашли, держит последнее место
    onPlayerPresenceChanged: if (playerLeaving) { const t = Theme.target(playerFilm); if (t) playerHome = t }

    NumberAnimation {
        id: presenceAnim
        target: win
        property: "playerPresence"
        easing.type: Easing.BezierSpline
        easing.bezierCurve: Theme.fly
        onFinished: {
            if (win.playerPresence === 0 && win.playerLeaving) {
                win.playerLeaving = false
                if (player.closing) player.finishClose()
                Ui.trimMemory()
            } else if (win.playerPresence === 1 && !win.playerPip && win.pipMorph === 0) {
                // При открытии экрана плеера — лёгкая сборка мусора медиатеки под ним (без сброса страниц ОС)
                Ui.trimMemory(); Ui.dropPosterCache()
            }
        }
    }
    NumberAnimation {
        id: pipAnim
        target: win
        property: "pipMorph"
        easing.type: Easing.BezierSpline
        easing.bezierCurve: Theme.ease
        onFinished: {
            if (win.pipMorph === 0 && !win.playerPip && playerLoader.item)
                playerLoader.item.restoreFocus()
        }
    }
    NumberAnimation {
        id: pipCloseAnim
        target: win
        property: "pipFade"
        easing.type: Easing.OutCubic
        onFinished: win.finishPipClose()
    }

    Item {
        id: flightContainer
        z: pipMode ? 50 : 58
        anchors.fill: parent
        visible: win.playerPresence > 0 || player.open || win.pipMorph > 0 || win.pipClosing

        // весь полёт глотает мышь: медиатека под плеером не реагирует (в режиме PiP клики и скролл проходят в медиатеку)
        MouseArea {
            anchors.fill: parent
            enabled: !win.playerPip && !win.pipClosing && win.playerPresence > 0
            acceptedButtons: Qt.AllButtons
            hoverEnabled: true
            onWheel: (w) => w.accepted = true
        }

        readonly property bool pipMode: win.playerPip || win.pipMorph > 0 || win.pipClosing
        readonly property real pipM: Math.max(0.0, Math.min(1.0, win.pipMorph))

        readonly property real p: win.playerPresence
        readonly property real e: Math.max(0.0, Math.min(1.0, 1.0 - p))
        // выход — в живое место постера, вход — из места в момент открытия; нет постера — запасная анимация
        readonly property var target: win.playerLeaving ? win.playerHome : win.playerFrom
        readonly property bool hasTarget: !pipMode && !!target && target.width > 1 && target.height > 1

        readonly property real ww: Math.max(100.0, win.width)
        readonly property real wh: Math.max(100.0, win.height)

        readonly property real sTarget: hasTarget ? 1.0 + (Math.max(target.width / ww, target.height / wh) - 1.0) * e : 1.0
        readonly property real sFallback: win.playerLeaving ? (0.86 + 0.14 * p) : (1.035 - 0.035 * p)
        readonly property real s: pipMode ? 1.0 : Math.max(0.01, hasTarget ? sTarget : sFallback)

        readonly property real flightW: Math.max(1.0, pipMode ? (ww + (win.pipW - ww) * pipM)
                                                              : (hasTarget ? (ww + (target.width - ww) * e) : (ww * s)))
        readonly property real flightH: Math.max(1.0, pipMode ? (wh + (win.pipH - wh) * pipM)
                                                              : (hasTarget ? (wh + (target.height - wh) * e) : (wh * s)))
        readonly property real flightLeft: pipMode ? (win.pipX * pipM)
                                                   : (hasTarget ? (target.x * e) : ((1.0 - s) * ww * 0.5))
        readonly property real flightTop: pipMode ? (win.pipY * pipM)
                                                  : (hasTarget ? (target.y * e) : ((1.0 - s) * wh * 0.5))

        readonly property real lw: flightW / s
        readonly property real lh: flightH / s
        readonly property real lx: (ww - lw) * 0.5
        readonly property real ly: (wh - lh) * 0.5

        // запасной вход — без скругления, просто проявляется (Main.kt)
        readonly property real flightRadius: pipMode ? (12.0 * pipM)
                                             : hasTarget ? 14.0 * e : win.playerLeaving ? 28.0 * e : 0
        readonly property real flightOpacity: pipMode ? (win.pipClosing ? win.pipFade : 1.0)
                                              : hasTarget ? Math.min(1.0, Math.max(0.0, p / 0.28))
                                              : win.playerLeaving ? Math.min(1.0, Math.max(0.0, p * 1.6)) : p
        readonly property real pipScale: win.pipClosing ? (0.92 + 0.08 * win.pipFade) : 1.0

        // Мягкая тень под карточкой внутриоконного PiP (без внешних модулей графических эффектов)
        Item {
            visible: flightContainer.pipMode && flightContainer.pipM > 0.01
            x: flightContainer.flightLeft
            y: flightContainer.flightTop
            width: flightContainer.flightW
            height: flightContainer.flightH
            scale: flightContainer.pipScale
            transformOrigin: Item.Center
            opacity: flightContainer.flightOpacity * flightContainer.pipM
            Rectangle { x: -10; y: -4; width: parent.width + 20; height: parent.height + 24; radius: 22; color: "#12000000" }
            Rectangle { x: -5; y: -1; width: parent.width + 10; height: parent.height + 14; radius: 17; color: "#1F000000" }
            Rectangle { x: -2; y: 2; width: parent.width + 4; height: parent.height + 6; radius: 14; color: "#2E000000" }
        }

        Item {
            id: flightClipper
            x: flightContainer.flightLeft
            y: flightContainer.flightTop
            width: flightContainer.flightW
            height: flightContainer.flightH
            scale: flightContainer.pipScale
            transformOrigin: Item.Center
            clip: true
            opacity: flightContainer.flightOpacity
            // улетающий плеер кнопки не нажимает (мышь достаётся MouseArea выше и пропадает)
            enabled: !win.playerLeaving && !win.pipClosing

            layer.enabled: flightContainer.flightRadius > 0.5 && flightClipper.width > 20 && flightClipper.height > 20
            layer.smooth: true
            layer.effect: ShaderEffect {
                property real radius: flightContainer.flightRadius
                property size size: Qt.size(flightClipper.width, flightClipper.height)
                fragmentShader: "qrc:/sm/shaders/rounded.frag.qsb"
            }

            Loader {
                id: playerLoader
                width: flightContainer.pipMode ? flightClipper.width : win.width
                height: flightContainer.pipMode ? flightClipper.height : win.height
                x: flightContainer.pipMode ? 0 : -flightContainer.s * flightContainer.lx
                y: flightContainer.pipMode ? 0 : -flightContainer.s * flightContainer.ly
                scale: flightContainer.pipMode ? 1.0 : flightContainer.s
                transformOrigin: Item.TopLeft
                focus: active && !win.playerPip
                active: player.open || win.playerPresence > 0 || win.pipMorph > 0 || win.pipClosing
                sourceComponent: Component { PlayerView {} }
            }
        }

        // Тонкая рамка для визуального отделения PiP от тёмного фона приложения
        Rectangle {
            visible: flightContainer.pipMode && flightContainer.pipM > 0.01
            x: flightContainer.flightLeft
            y: flightContainer.flightTop
            width: flightContainer.flightW
            height: flightContainer.flightH
            scale: flightContainer.pipScale
            transformOrigin: Item.Center
            radius: flightContainer.flightRadius
            color: "transparent"
            border.color: "#33FFFFFF"
            border.width: 1
            opacity: flightContainer.flightOpacity * flightContainer.pipM
        }

        Binding {
            target: playerLoader.item
            property: "inAppPip"
            value: flightContainer.pipMode
            when: playerLoader.status === Loader.Ready && !!playerLoader.item
        }
        Binding {
            target: playerLoader.item
            property: "pipMorphing"
            value: pipAnim.running
            when: playerLoader.status === Loader.Ready && !!playerLoader.item
        }
        Connections {
            target: playerLoader.item
            ignoreUnknownSignals: true
            function onMinimizeToPipRequested() { win.enterPip() }
            function onExpandFromPipRequested() { win.exitPip() }
            function onPopOutToMiniRequested() { win.popOutToMini() }
            function onPipDragStarted(sx, sy) { win.beginPipDrag(sx, sy) }
            function onPipDragMoved(sx, sy) { win.movePipDrag(sx, sy) }
            function onPipDragEnded() { win.endPipDrag() }
        }
    }

    // Свой заголовок окна: перетаскивание, «Свернуть», «Развернуть», «Закрыть» — поверх всего, кроме полного экрана
    // и мини-плеера. В плеере кнопки гаснут и появляются вместе с его панелями.
    TitleBar {
        id: titleBar
        z: 60
        y: win.inset
        width: parent.width
        visible: !windowMode.fullscreen && !windowMode.mini
        shown: !player.open || flightContainer.pipMode || !playerLoader.item || playerLoader.item.barsShown
        plate: (!player.open || win.playerPip) && win.playerPresence === 0
        // в плеере слева его кнопки «Назад» и «Поверх окон» (до 118 px)
        dragLeft: (player.open && !win.playerPip) ? 130 : shell.visible ? sidebar.width : 0
        onActivity: if (player.open && !win.playerPip && playerLoader.item) playerLoader.item.poke()
    }
    // Вне Windows окно без системной рамки: размер меняют края окна
    Repeater {
        model: windowMode.edgeResize ? [
            { e: Qt.LeftEdge, c: Qt.SizeHorCursor }, { e: Qt.RightEdge, c: Qt.SizeHorCursor },
            { e: Qt.TopEdge, c: Qt.SizeVerCursor }, { e: Qt.BottomEdge, c: Qt.SizeVerCursor },
            { e: Qt.LeftEdge | Qt.TopEdge, c: Qt.SizeFDiagCursor }, { e: Qt.RightEdge | Qt.BottomEdge, c: Qt.SizeFDiagCursor },
            { e: Qt.RightEdge | Qt.TopEdge, c: Qt.SizeBDiagCursor }, { e: Qt.LeftEdge | Qt.BottomEdge, c: Qt.SizeBDiagCursor }
        ] : []
        MouseArea {
            required property var modelData
            readonly property int e: modelData.e
            readonly property bool horiz: e === Qt.LeftEdge || e === Qt.RightEdge
            readonly property bool vert: e === Qt.TopEdge || e === Qt.BottomEdge
            // справа сверху — кнопки окна: верхний край до них не доходит, правый начинается под ними, угла нет
            readonly property real capRoom: titleBar.visible ? 46 * 3 : 0
            readonly property real capTop: titleBar.visible ? win.inset + titleBar.height : 0
            visible: !(capRoom > 0 && e === (Qt.RightEdge | Qt.TopEdge))
            z: 70
            x: e & Qt.RightEdge ? win.width - width : 0
            y: e & Qt.BottomEdge ? win.height - height : e === Qt.RightEdge ? capTop : 0
            width: vert ? (e === Qt.TopEdge ? win.width - capRoom : win.width) : horiz ? 5 : 10
            height: horiz ? win.height - y : vert ? 5 : 10
            cursorShape: modelData.c
            onPressed: windowMode.startResize(e)
        }
    }

    // после входа: есть ли обновление; «Что нового» — когда медиатека уже на экране
    readonly property bool signedIn: lib.authenticated === 1
    onSignedInChanged: if (signedIn) { updater.check(); whatsNewDelay.start() }
    Timer { id: whatsNewDelay; interval: 700; onTriggered: updater.loadWhatsNew() }

    // проверка вёрстки без мыши: SM_OPEN=play:<id>:<путь> | versions:<id>,<id> | settings | recap | add[:film|audio:<magnet>]
    // | search:<запрос> | discover[:запрос] | trackers[:вкладка] | together[:create|<код>] | toast:<текст>
    Timer {
        running: Ui.env("SM_OPEN") !== ""
        interval: 2500
        onTriggered: {
            const a = Ui.env("SM_OPEN").split(":")
            if (a[0] === "play") dialogs.play_(Number(a[1]), a.slice(2).join(":"))
            else if (a[0] === "versions") dialogs.versions(libraryPage.model, "Версии", a[1].split(",").map(Number))
            else if (a[0] === "settings") { settingsSheet.open = true; if (a[1]) settingsSheet.scrollTo(Number(a[1])) }
            else if (a[0] === "recap") recapSheet.open = true
            else if (a[0] === "add") {
                win.select(3)
                if (a[1] === "audio") { addPage.mode = 1; addPage.audioModel.addInput(a.slice(2).join(":")) }
                else if (a[1] === "film") addPage.addLinks(a.slice(2).join(":"))
            }
            else if (a[0] === "mine") {
                win.select(1)
                minePage.mineTab = a[1] === "history" ? 1 : a[1] === "ratings" ? 2 : 0
            }
            else if (a[0] === "search") { win.select(2); searchPage.search(a.slice(1).join(":")) }
            else if (a[0] === "downloads") win.select(5)
            else if (a[0] === "discover") { win.select(2); searchPage.openAi(a.slice(1).join(":")) }
            else if (a[0] === "together") { win.select(4); if (a[1] === "create") party.create(); else if (a[1]) party.join(a[1]) }
            else if (a[0] === "trackers") { win.select(2); searchPage.openTrackers(Number(a[1] || 0)) }
            else if (a[0] === "list") libraryPage.model.viewMode = 1
            else if (a[0] === "toast") dialogs.say(a.slice(1).join(":"))
            else if (a[0] === "video") player.startPreview(a.slice(1).join(":"), "", 0, "Проверка видео")
        }
    }

    Shortcut {
        sequence: "Ctrl+K"
        enabled: win.signedIn && win.tab <= 1 && (!player.open || win.playerPip) && !dialogs.modalOpen && !settingsSheet.open && !recapSheet.open && !releases.open
        onActivated: (win.tab === 1 ? minePage : libraryPage).focusSearch()
    }
    Shortcut {
        sequence: "F11"
        enabled: !player.open || win.playerPip
        onActivated: windowMode.toggleFullscreen()
    }
}
