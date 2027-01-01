import QtQuick
import QtQuick.Controls.Basic as C
import Suslik.Native

// «Смотреть» (PlayDialog.kt): фильм — обложка, факты, «с места» или «с начала», одна кнопка; сериал — то же и выбор сезона
// и серии; сборник — список фильмов. Ссылки готовит PlayModel, кнопка включается, когда готово всё.
Sheet {
    id: d
    readonly property alias model: m
    signal play()
    signal roomFilmSelected()
    signal findRequested(string title)
    readonly property bool roomCard: party.inRoom && !m.standalone
    readonly property bool hostCard: roomCard && party.isHost
    readonly property bool guestCard: roomCard && party.guest
    readonly property bool queueLocked: party.pollActive || party.spinActive
    readonly property string roomTarget: [m.magnetId, m.seasonIndex, m.episodeIndex, m.filmIndex].join("/")
    property bool personalResume: false
    onRoomTargetChanged: personalResume = false
    onGuestCardChanged: personalResume = false
    readonly property string rateTid: open ? m.tid : ""
    onRateTidChanged: ratingsModel.loadTitle(rateTid)
    function showStandalone(entry) { m.loadStandalone(entry); open = true; updateArtwork() }
    readonly property var watchedDetail: ratingsModel.detail.watched
    readonly property int watchedEpisode: m.episodeNumber >= 0 ? m.episodeNumber
        : m.standalone ? (watchedDetail?.e ?? -1) : -1
    readonly property int watchedSeason: m.seasonNumber >= 0 ? m.seasonNumber
        : watchedEpisode >= 0 ? (watchedDetail?.s ?? 1) : -1
    readonly property var watchedUnit: watchedEpisode < 0 ? watchedDetail
        : watchedDetail?.episodes?.["S" + watchedSeason + "E" + watchedEpisode]
    signal changeVersion(string title, var ids)
    maxWidth: m.kind === 2 ? 620 : 840
    pad: 18
    readonly property color heroFill: "#151820"
    readonly property color controlFill: "#191e29"
    readonly property color controlHover: "#222737"
    readonly property color controlEdge: "#2c3343"
    readonly property color controlAccent: "#b9b1e6"
    cardBackground: Rectangle {
        radius: 22
        color: "#12161e"
        border.color: "#2a313e"
    }
    property string artwork: ""
    function updateArtwork() {
        artwork = (open || visible) && m.kind !== 2 ? lib.backdropFor(m.magnetId) : ""
    }
    onOpenChanged: { personalResume = false; updateArtwork() }
    onVisibleChanged: updateArtwork()
    Connections { target: lib; function onHeroReady() { d.updateArtwork() } }
    onDismissed: open = false
    function show(magnetId, path) { m.load(magnetId, path); open = true; updateArtwork() }

    PlayModel {
        id: m
        library: lib
        onPlayRequested: { d.open = false; d.play() }
    }

    // Содержимое прокручивается: на маленьком экране (1366×768, масштаб 125–150 %) карточка не выше окна,
    // нижние кнопки не вылезают за неё
    Flickable {
        id: scroller
        width: parent.width + vbar.width
        height: Math.max(0, Math.min(content.implicitHeight, Math.min(680, d.height - 48) - d.pad * 2))
        contentHeight: content.implicitHeight
        clip: true
        interactive: contentHeight > height + 1
        boundsBehavior: Flickable.StopAtBounds
        LibraryWheel { id: dialogWheel; viewport: scroller; enabled: scroller.interactive }
        Connections {
            target: d
            function onOpenChanged() {
                dialogWheel.stop()
                if (d.open) scroller.contentY = 0
            }
        }
        C.ScrollBar.vertical: C.ScrollBar {
            id: vbar
            visible: scroller.interactive
            width: 12
            padding: 4
            policy: C.ScrollBar.AlwaysOn
            background: Item {}
            contentItem: Rectangle {
                implicitWidth: 4; radius: 2
                color: vbar.pressed ? "#66FFFFFF" : vbar.hovered ? "#4DFFFFFF" : "#33FFFFFF"
            }
        }
        Column {
            id: content
            width: scroller.width - vbar.width

            // ---- фильм и сериал: обложка, название, факты, описание ----
            Item {
                id: hero
                readonly property bool expectBackdrop: d.artwork !== "" && backdrop.status !== Image.Error
                readonly property bool hasBackdrop: backdrop.status === Image.Ready
                visible: m.kind !== 2
                width: parent.width
                height: Math.max(poster.visible || expectBackdrop ? 198 : 154,
                                 info.implicitHeight + (width < 560 ? 48 : 32))
                Rounded {
                    anchors.fill: parent
                    radius: 16
                    Rectangle { anchors.fill: parent; color: d.heroFill }
                    Image {
                        id: backdrop
                        anchors.right: parent.right
                        width: parent.width * 0.68; height: parent.height
                        source: d.artwork ? "image://suslik" + d.artwork : ""
                        asynchronous: true; sourceSize.width: 1280
                        fillMode: Image.PreserveAspectCrop
                        opacity: 0.72
                        clip: true
                    }
                    Rectangle {
                        anchors.fill: parent
                        visible: hero.hasBackdrop
                        gradient: Gradient {
                            orientation: Gradient.Horizontal
                            GradientStop { position: 0.46; color: d.heroFill }
                            GradientStop { position: 0.62; color: "#AA151820" }
                            GradientStop { position: 0.92; color: hero.width >= 720 ? "#00151820" : "#BB151820" }
                        }
                    }
                }
                Rounded {
                    id: poster
                    x: 12; anchors.verticalCenter: parent.verticalCenter
                    visible: !hero.expectBackdrop && !!m.poster && hero.width >= 560
                    width: 118; height: 174
                    radius: 12
                    Rectangle { anchors.fill: parent; gradient: Gradient { GradientStop { position: 0; color: Theme.glassEdge } GradientStop { position: 1; color: "#10131B" } } }
                    Image { anchors.fill: parent; source: m.poster ? "image://suslik" + m.poster : ""; sourceSize: Qt.size(240, 360); fillMode: Image.PreserveAspectCrop; asynchronous: true }
                }
                Rectangle { visible: poster.visible; anchors.fill: poster; radius: 12; color: "transparent"; border.color: Theme.glassEdge }
                Column {
                    id: info
                    x: poster.visible ? poster.x + poster.width + 18 : hero.width < 560 ? 16 : 22
                    y: hero.width < 560 ? 34 : (hero.height - height) / 2
                    width: hero.expectBackdrop && hero.width >= 640 ? hero.width * 0.56
                        : Math.max(0, hero.width - x - (hero.width < 560 ? 16 : 44))
                    RoomBadge {}
                    Text {
                        width: parent.width
                        text: m.heading
                        textFormat: Text.PlainText
                        color: Theme.text
                        font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: hero.width < 560 ? 20 : 25
                        lineHeight: font.pixelSize + 6; lineHeightMode: Text.FixedHeight
                        maximumLineCount: 2; wrapMode: Text.Wrap; elide: Text.ElideRight
                    }
                    Flow {
                        topPadding: 8
                        width: parent.width
                        spacing: 6
                        Repeater { model: m.chips; DChip { required property string modelData; text: modelData } }
                        Text { visible: m.rating !== ""; height: 22; verticalAlignment: Text.AlignVCenter; text: "TMDB ★ " + m.rating; color: "#f0b858"; font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 12 }
                    }
                    Text {
                        visible: m.overview !== ""
                        topPadding: 10
                        width: parent.width
                        text: m.overview
                        textFormat: Text.PlainText
                        color: "#c5cad6"; font.family: Theme.onest; font.pixelSize: 14
                        lineHeight: 19; lineHeightMode: Text.FixedHeight
                        maximumLineCount: 4; wrapMode: Text.Wrap; elide: Text.ElideRight
                    }
                }
                Rectangle {
                    anchors.fill: parent
                    radius: 16
                    color: "transparent"
                    border.color: d.controlEdge
                }
                CloseCircle {
                    anchors { right: parent.right; rightMargin: 2; top: parent.top; topMargin: 2 }
                    onClicked: d.open = false
                }
            }

            // ---- сборник: постер, название, подсказка, список фильмов ----
            Item {
                visible: m.kind === 2
                width: parent.width
                height: Math.max(cposter.height, coll.implicitHeight)
                Rounded {
                    id: cposter
                    width: 132; height: 198
                    radius: 14
                    readonly property var ownerId: d.open ? m.magnetId : 0
                    property string shownSource: ""
                    readonly property string desiredSource: d.open && m.poster ? "image://suslik" + m.poster : ""
                    function commitIfReady() {
                        if (d.open && desiredSource !== "" && cposterLoader.status === Image.Ready
                            && cposterLoader.source.toString() === desiredSource && ownerId === m.magnetId)
                            shownSource = desiredSource
                    }
                    onOwnerIdChanged: {
                        shownSource = ""
                        commitIfReady()
                    }
                    onDesiredSourceChanged: commitIfReady()
                    Rectangle { anchors.fill: parent; gradient: Gradient { GradientStop { position: 0; color: Theme.glassEdge } GradientStop { position: 1; color: "#10131B" } } }
                    Image { anchors.fill: parent; source: cposter.shownSource; sourceSize: Qt.size(310, 490); fillMode: Image.PreserveAspectCrop; asynchronous: true; cache: true }
                    Image {
                        id: cposterLoader
                        anchors.fill: parent
                        visible: false
                        source: cposter.desiredSource
                        sourceSize: Qt.size(310, 490)
                        fillMode: Image.PreserveAspectCrop
                        asynchronous: true; cache: true
                        onStatusChanged: if (status === Image.Ready) cposter.commitIfReady()
                    }
                }
                Rectangle { anchors.fill: cposter; radius: 14; color: "transparent"; border.color: Theme.glassEdge }
                Column {
                    id: coll
                    anchors { left: cposter.right; leftMargin: 14; right: parent.right }
                    Item {
                        width: parent.width; height: ch.implicitHeight
                        Column {
                            id: ch
                            width: parent.width - 44
                            RoomBadge {}
                            Text { width: parent.width; text: m.heading; color: "white"; font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: 20; wrapMode: Text.Wrap }
                            Text { width: parent.width; topPadding: 4; text: m.collectionLine; color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13; wrapMode: Text.Wrap }
                        }
                        CloseCircle { anchors.right: parent.right; onClicked: d.open = false }
                    }
                    Item { width: 1; height: 10 }
                    Rectangle {
                        width: parent.width; height: hint.implicitHeight + 16
                        radius: 10; color: Theme.glassFill; border.color: Theme.glassEdge
                        Row {
                            x: 10; width: parent.width - 20; anchors.verticalCenter: parent.verticalCenter
                            spacing: 8
                            Icon { name: "info"; size: 15; color: "#60A5FA"; anchors.verticalCenter: parent.verticalCenter }
                            Text { id: hint; width: parent.width - 23; text: m.collectionHint; color: "#C0C7D6"; font.family: Theme.onest; font.pixelSize: 13; wrapMode: Text.Wrap }
                        }
                    }
                    Item { width: 1; height: 10 }
                    Flickable {
                        id: filmsList
                        width: parent.width
                        height: Math.min(208, filmsCol.height)
                        contentHeight: filmsCol.height
                        clip: true
                        boundsBehavior: Flickable.StopAtBounds
                        interactive: contentHeight > height + 1
                        // Колесо над списком крутит список, а не весь диалог (у диалога свой WheelHandler)
                        WheelHandler {
                            enabled: filmsList.interactive
                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
                            onWheel: (ev) => {
                                const dy = ev.pixelDelta.y !== 0 ? ev.pixelDelta.y : ev.angleDelta.y / 120 * 90
                                filmsList.contentY = Math.max(0, Math.min(filmsList.contentHeight - filmsList.height, filmsList.contentY - dy))
                            }
                        }
                        C.ScrollBar.vertical: C.ScrollBar {
                            id: filmsBar
                            visible: filmsList.interactive
                            width: 8; padding: 2
                            policy: C.ScrollBar.AlwaysOn
                            minimumSize: 24 / Math.max(1, filmsList.height)
                            background: Item {}
                            contentItem: Rectangle {
                                implicitWidth: 4; radius: 2
                                color: filmsBar.pressed ? "#66FFFFFF" : filmsBar.hovered ? "#4DFFFFFF" : "#33FFFFFF"
                            }
                        }
                        Column {
                            id: filmsCol
                            width: parent.width
                            spacing: 7
                            Repeater {
                                model: m.films
                                Btn {
                                    id: fr
                                    required property var modelData
                                    required property int index
                                    readonly property bool sel: index === m.filmIndex
                                    width: filmsCol.width; height: 52
                                    hoverUp: 1
                                    onClicked: m.filmIndex = index
                                    Rectangle { anchors.fill: parent; radius: 12; color: fr.sel ? Theme.accentSoft : Theme.glassFill; border.color: fr.sel ? Theme.accentEdge : Theme.glassEdge }
                                    Row {
                                        x: 10; anchors.verticalCenter: parent.verticalCenter
                                        spacing: 10
                                        Item {
                                            width: 34; height: 44
                                            readonly property string p: fr.modelData.poster || ""
                                            Rectangle { anchors.fill: parent; radius: 6; color: "#181D2A" }
                                            RoundedImage { anchors.fill: parent; radius: 6; source: parent.p ? "image://suslik" + parent.p : ""; sourceSize: Qt.size(68, 88) }
                                        }
                                        Rectangle {
                                            width: 24; height: 24; radius: 6; color: "#1D2638"
                                            anchors.verticalCenter: parent.verticalCenter
                                            Text { anchors.centerIn: parent; text: fr.index + 1; color: "white"; font.family: Theme.onest; font.weight: Font.Bold; font.pixelSize: 12 }
                                        }
                                        Column {
                                            width: fr.width - 10 - 34 - 24 - 20 - 30 - 20
                                            anchors.verticalCenter: parent.verticalCenter
                                            Text { width: parent.width; text: fr.modelData.title; color: "white"; font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 14; elide: Text.ElideRight }
                                            Text { text: fr.modelData.details; visible: text.length > 0; color: "#7E879B"; font.family: Theme.onest; font.pixelSize: 12 }
                                        }
                                    }
                                    Rectangle { // переключатель
                                        anchors { right: parent.right; rightMargin: 12; verticalCenter: parent.verticalCenter }
                                        width: 20; height: 20; radius: 10; color: "transparent"
                                        border.width: 1.5; border.color: fr.sel ? "#4A80F5" : "#384359"
                                        Rectangle { visible: fr.sel; anchors.centerIn: parent; width: 10; height: 10; radius: 5; color: "#4A80F5" }
                                    }
                                }
                            }
                        }
                        Component.onCompleted: if (m.filmIndex > 2) contentY = Math.min(contentHeight - height, m.filmIndex * 59)
                    }
                }
            }

            // сериал: сначала сезон и серия, потом «Смотреть» — выбрал серию, включил
            Grid {
                id: playback
                visible: !m.standalone
                width: parent.width
                columns: m.kind === 1 && width >= 620 ? 2 : 1
                columnSpacing: 18
                rowSpacing: 12
                topPadding: m.kind === 2 ? 0 : 14
                Column {
                    id: episodesPane
                    visible: m.kind === 1
                    width: playback.columns === 2 ? playback.width * 0.44 : playback.width
                    spacing: 10
                    Selector {
                        width: parent.width
                        label: Ui.tx("library.sezon"); value: m.seasonValue; items: m.seasons
                        onPicked: (i) => m.seasonIndex = i
                    }
                    ListView {
                        id: episodeList
                        width: parent.width; height: Math.min(216, contentHeight)
                        clip: true; spacing: 4
                        model: m.episodes
                        currentIndex: m.episodeIndex
                        boundsBehavior: Flickable.StopAtBounds
                        C.ScrollBar.vertical: C.ScrollBar {}
                        delegate: Btn {
                            id: episode
                            required property int index
                            required property string modelData
                            readonly property bool chosen: index === m.episodeIndex
                            width: episodeList.width - 10; height: 40
                            hoverUp: 1
                            onClicked: m.episodeIndex = index
                            Rectangle {
                                anchors.fill: parent; radius: 10
                                color: episode.chosen ? Theme.accentSoft : episode.hovered ? Theme.glassFillHover : Theme.booth
                            }
                            Text {
                                anchors.verticalCenter: parent.verticalCenter
                                x: 14; width: parent.width - 46
                                text: episode.modelData; elide: Text.ElideRight
                                color: episode.chosen ? Theme.accentHover : Theme.text
                                font.family: Theme.onest; font.pixelSize: 15
                            }
                            Icon {
                                visible: episode.chosen
                                anchors { right: parent.right; rightMargin: 14; verticalCenter: parent.verticalCenter }
                                name: "play"; size: 14; color: Theme.accent
                            }
                        }
                    }
                }
                Column {
                    width: playback.columns === 2 ? playback.width - episodesPane.width - playback.columnSpacing : playback.width
                    Btn {
                        id: verBtn
                        visible: !m.standalone && (m.hasMultipleVersions || (m.kind !== 2 && m.versionLabel !== ""))
                        width: parent.width
                        height: 38
                        enabled_: m.hasMultipleVersions
                        hoverUp: 1
                        onClicked: {
                            const t = m.versionTitle, ids = m.versionIds
                            if (m.kind !== 1) d.open = false
                            d.changeVersion(t, ids)
                        }
                        Rectangle {
                            anchors.fill: parent; radius: 10
                            color: verBtn.enabled_ && verBtn.hovered ? d.controlHover : d.controlFill
                            border.color: d.controlEdge
                        }
                        Text {
                            anchors { left: parent.left; leftMargin: 12; verticalCenter: parent.verticalCenter }
                            width: Math.max(0, parent.width - 24 - (changeLbl.visible ? changeLbl.width + 12 : 0))
                            text: m.versionLabel
                            color: Theme.text; font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13
                            elide: Text.ElideRight
                        }
                        Text {
                            id: changeLbl
                            visible: verBtn.enabled_
                            anchors { right: parent.right; rightMargin: 12; verticalCenter: parent.verticalCenter }
                            width: Math.min(implicitWidth, m.versionLabel ? parent.width * 0.55 : parent.width - 24)
                            text: m.kind === 1 ? Ui.tx("player.kachestvo") : Ui.tx("library.vyberite_versiyu")
                            color: d.controlAccent; font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 13
                            elide: Text.ElideRight
                        }
                    }
                    // ---- состояние, место, «Смотреть» ----
                    Text {
                        visible: (!d.roomCard || d.guestCard && !m.loading && !m.canWatch) && m.kind !== 2 && m.status !== ""
                        topPadding: m.kind === 1 ? 8 : 10; bottomPadding: 6
                        width: parent.width
                        text: m.status
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 12
                        wrapMode: Text.Wrap
                    }
                    Item { visible: m.kind === 2; width: 1; height: 12 }
                    Text {
                        visible: d.roomCard
                        width: parent.width; topPadding: 8; bottomPadding: 6
                        text: Ui.tx(d.hostCard ? "party.card_host_choice" : "party.card_guest_choice")
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
                    }
                    Grid {
                        visible: d.guestCard || m.resumeLabel !== ""
                        width: parent.width
                        columns: width < 380 || d.guestCard && !m.resumeLabel ? 1 : 2
                        spacing: 10
                        bottomPadding: 10
                        // обе карточки одной высоты (у «Продолжить» ещё полоска прогресса)
                        StartOption {
                            id: resumeOpt
                            visible: d.guestCard || m.resumeLabel !== ""
                            width: (parent.width - parent.spacing * (parent.columns - 1)) / parent.columns
                            height: Math.max(natural, againOpt.natural)
                            title: d.guestCard ? m.kind === 1 ? m.episodeValue : Ui.tx("party.card_propose") : m.resumeLabel
                            hint: d.guestCard ? m.kind === 1 ? Ui.tx("party.card_propose") : ""
                                : Ui.tx(d.hostCard ? "party.card_resume_all" : "library.prodolzhit_s_proshlogo_mesta")
                            on: d.guestCard ? !d.personalResume : !m.fromStart
                            icon: d.guestCard ? "" : "play"
                            glyph: d.guestCard ? "+" : ""
                            progress: d.guestCard ? -1 : m.resumeFraction
                            onClicked: { if (d.guestCard) d.personalResume = false; else m.fromStart = false }
                        }
                        StartOption {
                            id: againOpt
                            visible: m.resumeLabel !== ""
                            width: resumeOpt.width
                            height: parent.columns === 2 ? resumeOpt.height : natural
                            title: d.guestCard ? Ui.tx("party.card_continue_at", { time: m.resumeTime }) : Ui.tx("library.det_s_nachala")
                            hint: Ui.tx(d.guestCard ? "party.card_for_self" : d.hostCard ? "party.card_restart" : "library.det_smotret_zanovo")
                            on: d.guestCard ? d.personalResume : m.fromStart
                            icon: d.guestCard ? "play" : ""
                            glyph: d.guestCard ? "" : "↺"
                            progress: d.guestCard ? m.resumeFraction : -1
                            onClicked: { if (d.guestCard) d.personalResume = true; else m.fromStart = true }
                        }
                    }
                    Btn {
                        id: watch
                        visible: !m.standalone
                        width: parent.width; height: 44
                        hoverUp: 1
                        enabled_: d.hostCard ? m.canSelectFilm : d.guestCard ? m.canSelectFilm && !d.queueLocked : m.canWatch
                        onClicked: {
                            if (d.hostCard) {
                                if (m.selectFilm()) { d.open = false; d.roomFilmSelected() }
                            } else if (d.guestCard) {
                                m.suggestFilm()
                            } else {
                                if (d.watchedUnit?.completed && !d.watchedUnit.rewatching) m.fromStart = true
                                m.play()
                            }
                        }
                        Rectangle {
                            anchors.fill: parent; radius: 12
                            color: !watch.enabled_ ? d.controlFill : watch.pressed ? "#5240ae" : watch.hovered ? "#6957d3" : "#5c49c2"
                            border.color: watch.enabled_ ? "#7665d1" : d.controlEdge
                        }
                        Row {
                            anchors.centerIn: parent
                            spacing: 8
                            Icon { visible: !d.guestCard; name: "play"; size: 12; color: watch.enabled_ ? Theme.text : Theme.dim; anchors.verticalCenter: parent.verticalCenter }
                            Text {
                                text: d.hostCard ? Ui.tx("party.card_select") : d.guestCard ? "+  " + Ui.tx("party.card_suggest")
                                    : m.loading ? Ui.tx("library.gotovim") : d.watchedUnit?.completed && !d.watchedUnit.rewatching ? Ui.tx("mine_tabs.rewatch")
                                    : m.resumeLabel && !m.fromStart ? Ui.tx("library.prodolzhit") : Ui.tx("library.smotret")
                                color: watch.enabled_ ? Theme.text : Theme.dim; font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 14
                            }
                        }
                    }
                    Text {
                        visible: d.roomCard
                        width: parent.width; topPadding: 6; bottomPadding: 8
                        horizontalAlignment: Text.AlignHCenter; wrapMode: Text.Wrap
                        text: d.hostCard
                            ? Ui.tx(m.kind === 1 ? "party.card_select_episode_hint" : "party.card_select_hint",
                                    { episode: m.episodeNumber, count: party.memberCount })
                            : d.queueLocked ? Ui.tx(party.pollActive ? "party.room_poll_active" : "party.room_spin_active")
                            : Ui.tx("party.card_suggest_hint")
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 12
                    }
                    ShelfButton {
                        visible: d.roomCard
                        width: parent.width
                        enabled_: d.hostCard ? m.canSelectFilm && !d.queueLocked : m.canWatch
                        text: d.hostCard ? "+  " + Ui.tx("party.card_queue")
                            : Ui.tx(m.loading ? "library.gotovim" : "party.card_watch_personally")
                        icon: d.guestCard ? "play" : ""
                        iconColor: d.controlAccent
                        onClicked: {
                            if (d.hostCard) { m.suggestFilm(); return }
                            m.fromStart = !d.personalResume || !m.resumeLabel
                            party.leave()
                            m.play()
                        }
                    }
                    Text {
                        visible: d.hostCard && d.queueLocked
                        width: parent.width; topPadding: 4
                        horizontalAlignment: Text.AlignHCenter; wrapMode: Text.Wrap
                        text: Ui.tx(party.pollActive ? "party.room_poll_active" : "party.room_spin_active")
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 12
                    }

                    // «Моя медиатека» и избранное
                    Grid {
                        visible: !m.standalone && m.kind !== 2
                        width: parent.width
                        columns: width < 410 ? 1 : 2
                        topPadding: 8
                        spacing: 10
                        ShelfButton {
                            width: (parent.width - parent.spacing * (parent.columns - 1)) / parent.columns
                            text: m.mine ? Ui.tx("library.det_iz_moey_mediateki") : Ui.tx("library.det_v_moyu_mediateku")
                            icon: "bookmark"; iconColor: m.mine ? Theme.accent : Theme.muted
                            onClicked: m.toggleMine()
                        }
                        ShelfButton {
                            width: (parent.width - parent.spacing * (parent.columns - 1)) / parent.columns
                            text: m.favorite ? Ui.tx("library.det_iz_izbrannogo") : Ui.tx("library.det_v_izbrannoe")
                            icon: "heart"; filledIcon: m.favorite; iconColor: m.favorite ? "#EC7293" : Theme.muted
                            onClicked: m.toggleFavorite()
                        }
                    }
                }
            }
            Item { visible: titleRatings.visible; width: 1; height: 12 }
            TitleRatings {
                id: titleRatings
                width: parent.width
                visible: m.standalone || !!detail.tid
                detail: ratingsModel.detail
                canRate: ratingsModel.discordAccount && !!detail.tid
                selfId: ratingsModel.userId
                watched: !!d.watchedUnit?.completed || !!d.watchedDetail?.manualTitleAt
                onPicked: score => ratingsModel.rate(detail.tid, score, m.heading)
                onToggleWatched: ratingsModel.markWatched(detail.tid, !watched, m.heading, m.magnetId, d.watchedDetail?.manualTitleAt ? -1 : d.watchedSeason,
                    d.watchedDetail?.manualTitleAt ? -1 : d.watchedEpisode, m.currentWatchKey)
                onRemoveScore: ratingsModel.removeRating(detail.tid)
            }
            Item { visible: m.standalone; width: 1; height: 12 }
            PillButton {
                visible: m.standalone
                text: Ui.tx("mine_tabs.find")
                onClicked: { d.open = false; d.findRequested(m.heading) }
            }
        }
    }

    component DChip: Rectangle {
        property alias text: t.text
        width: t.implicitWidth + 16; height: t.implicitHeight + 6
        radius: 7; color: "#232936"; border.color: "#323a4d"
        Text { id: t; anchors.centerIn: parent; color: "#D6DBE4"; font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 12 }
    }

    component RoomBadge: Item {
        visible: d.roomCard
        width: parent.width
        height: badgeText.implicitHeight + 13
        Rectangle {
            width: Math.min(parent.width, badgeText.implicitWidth + 34)
            height: badgeText.implicitHeight + 6
            radius: height / 2
            color: d.hostCard ? "#ecc277" : "#345ca5"
            Icon { visible: d.guestCard; x: 8; anchors.verticalCenter: parent.verticalCenter; name: "people"; size: 12 }
            Text { visible: d.hostCard; x: 8; anchors.verticalCenter: parent.verticalCenter; text: "♛"; color: "#33200a"; font.pixelSize: 13 }
            Text {
                id: badgeText
                x: 25; width: parent.width - 32; anchors.verticalCenter: parent.verticalCenter
                text: Ui.tx(d.hostCard ? "party.card_host_badge" : "party.card_guest_badge", { code: party.roomId })
                color: d.hostCard ? "#33200a" : "white"; font.family: Theme.onest; font.weight: Font.Bold; font.pixelSize: 11
                elide: Text.ElideRight
            }
        }
    }

    component StartOption: Btn {
        id: so
        property string title
        property string hint
        property bool on: false
        property string icon
        property string glyph
        property real progress: -1
        hoverUp: 1
        readonly property real natural: soCol.implicitHeight + 18
        height: natural
        Rectangle {
            anchors.fill: parent; radius: 12
            color: so.hovered ? d.controlHover : so.on ? "#1b202e" : d.controlFill
            border.color: so.on ? "#4c4967" : d.controlEdge
            Behavior on color { ColorAnimation { duration: 220 } }
        }
        Column {
            id: soCol
            x: 12; width: parent.width - 24
            anchors.verticalCenter: parent.verticalCenter
            Row {
                width: parent.width
                spacing: 10
                Rectangle {
                    width: 34; height: 34; radius: 17
                    color: so.on ? "#292d44" : "#212a3b"
                    border.color: so.on ? "#41435d" : "#30394c"
                    Icon { visible: so.icon !== ""; anchors.centerIn: parent; name: so.icon; size: 12; color: so.on ? d.controlAccent : "#acb6c8" }
                    Text { visible: so.glyph !== ""; anchors.centerIn: parent; text: so.glyph; rotation: -90; color: so.on ? d.controlAccent : "#acb6c8"; font.pixelSize: 17 }
                }
                Column {
                    width: parent.width - 44
                    anchors.verticalCenter: parent.verticalCenter
                    Text { width: parent.width; text: so.title; color: "white"; font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 14; elide: Text.ElideRight }
                    Text { visible: !!text; width: parent.width; text: so.hint; color: Theme.muted; font.family: Theme.onest; font.pixelSize: 12; elide: Text.ElideRight }
                }
            }
            Item {
                visible: so.progress >= 0
                width: parent.width; height: 10 + pct.implicitHeight - 4
                Rectangle {
                    anchors.verticalCenter: pct.verticalCenter
                    width: Math.max(0, parent.width - pct.implicitWidth - 10); height: 4; radius: 2; color: "#383f51"
                    Rectangle { width: parent.width * Math.max(0, Math.min(1, so.progress)); height: 4; radius: 2; color: "#a49bd7" }
                }
                Text { id: pct; y: 6; anchors.right: parent.right; text: Math.floor(so.progress * 100) + "%"; color: "#C3C9D6"; font.family: Theme.onest; font.pixelSize: 11 }
            }
        }
    }

    component ShelfButton: Btn {
        id: sb
        property string text
        property string icon
        property bool filledIcon: false
        property color iconColor
        height: 40; hoverUp: 1
        Accessible.role: Accessible.Button
        Accessible.name: text
        Accessible.onPressAction: if (enabled_) clicked()
        Rectangle {
            anchors.fill: parent; radius: 10
            color: sb.enabled_ && sb.hovered ? d.controlHover : "#171B25"
            border.color: sb.enabled_ && sb.hovered ? "#3D4359" : d.controlEdge
        }
        Row {
            anchors.centerIn: parent
            spacing: 8
            Icon {
                id: shelfIcon
                visible: !!name; name: sb.icon; filled: sb.filledIcon; size: 17
                color: sb.enabled_ ? sb.iconColor : Theme.dim
                anchors.verticalCenter: parent.verticalCenter
            }
            Text {
                width: Math.min(implicitWidth, Math.max(0, sb.width - 24 - (shelfIcon.visible ? shelfIcon.width + parent.spacing : 0)))
                elide: Text.ElideRight
                text: sb.text; color: sb.enabled_ ? "#DBDFEA" : Theme.dim
                font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 14
                anchors.verticalCenter: parent.verticalCenter
            }
        }
    }

    component Selector: Column {
        id: sel
        property string label
        property string value
        property var items: []
        signal picked(int index)
        Text { bottomPadding: 6; text: sel.label; color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13 }
        Btn {
            id: selBtn
            width: sel.width; height: 46; hoverUp: 1
            onClicked: menu.toggleFrom(selBtn, false, 4)
            Rectangle { anchors.fill: parent; radius: 12; color: selBtn.hovered ? "#161A26" : Theme.glassFill; border.color: selBtn.hovered ? "#323B50" : Theme.glassEdge }
            Text { x: 14; width: parent.width - 48; anchors.verticalCenter: parent.verticalCenter; text: sel.value; color: "white"; font.family: Theme.onest; font.pixelSize: 14; elide: Text.ElideRight }
            Icon { anchors { right: parent.right; rightMargin: 14; verticalCenter: parent.verticalCenter } name: "chevronDown"; size: 13; color: Theme.muted }
            SmMenu {
                id: menu
                width: selBtn.width
                height: Math.min(implicitHeight, 360)
                Instantiator {
                    model: sel.items
                    delegate: SmMenuItem { required property int index; required property string modelData; text: modelData; onTriggered: sel.picked(index) }
                    onObjectAdded: (i, o) => menu.insertItem(i, o)
                    onObjectRemoved: (i, o) => menu.removeItem(o)
                }
            }
        }
    }
}
