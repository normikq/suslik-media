import QtQuick
import QtQuick.Controls.Basic as Controls
import QtQuick.Dialogs
import QtCore

Sheet {
    id: sheet
    maxWidth: 920
    pad: 22
    readonly property color gold: "#ffcb79"
    readonly property color violet: "#c798ff"
    cardBackground: Canvas {
        onPaint: {
            const ctx = getContext("2d")
            ctx.reset()
            ctx.roundedRect(1, 1, width - 2, height - 2, 21, 21)
            ctx.clip()
            ctx.fillStyle = "#161827"
            ctx.fillRect(0, 0, width, height)
            for (const [x, y, color] of [[.11,.15,"#3bff9b34"], [.88,.2,"#389946ff"],
                                        [.1,.9,"#33983bff"], [.91,.86,"#364866ff"]]) {
                const g = ctx.createRadialGradient(width*x, height*y, 0, width*x, height*y, width*.29)
                g.addColorStop(0, color)
                g.addColorStop(1, "transparent")
                ctx.fillStyle = g
                ctx.fillRect(0, 0, width, height)
            }
        }
        onWidthChanged: requestPaint()
        onHeightChanged: requestPaint()
    }
    z: 12
    property int slide: 0
    property real progress: 0
    property bool paused: false
    readonly property var story: recap.data
    readonly property bool ready: !recap.loading && !recap.empty && recap.error === ""
                                  && story.year !== undefined && recap.available
    readonly property bool playing: open && ready && !Theme.simple && !paused
                                    && !hold.active && !yearMenu.visible && !picker.visible
    readonly property var headings: [Ui.tx("recap.totals"), Ui.tx("recap.taste"),
                                     Ui.tx("recap.togetherTitle"), Ui.tx("recap.archetype")]
    readonly property var slides: [totalsSlide, tasteSlide, togetherSlide, topSlide]
    readonly property var monthNames: Ui.tx("recap.monthNames").split("|")

    readonly property var fullMonths: Ui.tx("recap.fullMonths").split("|")

    function move(step) {
        const next = slide + step
        if (!ready || next < 0 || next >= slides.length) return
        clock.stop()
        progress = 0
        slide = next
        viewport.contentY = 0
        clock.start()
    }
    function restartStory() {
        clock.stop()
        progress = 0
        slide = 0
        paused = false
        viewport.contentY = 0
        if (open && ready) clock.start()
    }

    onDismissed: open = false
    onOpenChanged: {
        if (open) {
            recap.open()
            restartStory()
        } else {
            yearMenu.close()
            picker.close()
            clock.stop()
        }
    }
    onReadyChanged: restartStory()
    onPlayingChanged: {
        if (playing && !clock.running && progress < 1) clock.start()
    }
    Keys.onLeftPressed: move(-1)
    Keys.onRightPressed: move(1)
    Keys.onSpacePressed: if (ready && !Theme.simple) paused = !paused

    Connections {
        target: recap
        function onSessionChanged() {
            if (!recap.available) sheet.open = false
        }
    }

    NumberAnimation {
        id: clock
        target: sheet
        property: "progress"
        from: 0
        to: 1
        duration: 9000
        paused: running && !sheet.playing
        onFinished: if (sheet.slide < sheet.slides.length - 1) sheet.move(1)
    }

    FileDialog {
        id: picker
        title: Ui.tx("recap.download")
        fileMode: FileDialog.SaveFile
        defaultSuffix: "png"
        nameFilters: [Ui.tx("recap.pngFilter")]
        onAccepted: recap.savePng(selectedFile)
        onVisibleChanged: if (!visible && sheet.open) sheet.forceActiveFocus()
    }

    Item {
        width: parent.width
        height: 94

        Row {
            id: segments
            width: parent.width
            spacing: 8
            Repeater {
                model: sheet.slides.length
                delegate: Rectangle {
                    id: track
                    required property int index
                    width: (segments.width - (sheet.slides.length - 1) * segments.spacing) / sheet.slides.length
                    height: 7
                    radius: 4
                    color: Theme.line2
                    Rectangle {
                        width: parent.width * (track.index < sheet.slide || (Theme.simple && track.index === sheet.slide) ? 1 : track.index === sheet.slide ? sheet.progress : 0)
                        height: parent.height
                        radius: 4
                        gradient: Gradient {
                            orientation: Gradient.Horizontal
                            GradientStop { position: 0; color: "#ff983e" }
                            GradientStop { position: 1; color: sheet.gold }
                        }
                    }
                }
            }
        }

        Column {
            anchors { left: parent.left; right: toolbar.left; rightMargin: 14; top: segments.bottom; topMargin: 15 }
            spacing: 5
            Badge {
                text: Ui.tx("recap.entry")
                symbol: "sparkles"
            }
            Heading {
                width: parent.width
                text: sheet.ready ? sheet.headings[sheet.slide] : ""
                font.pixelSize: 28
                wrapMode: Text.NoWrap
                elide: Text.ElideRight
            }
        }

        Row {
            id: toolbar
            anchors { right: parent.right; verticalCenter: parent.verticalCenter }
            spacing: 8

            Btn {
                id: yearButton
                width: yearLabel.implicitWidth + 26
                height: 32
                enabled_: recap.years.length > 0
                opacity: enabled_ ? 1 : 0.55
                Accessible.name: Ui.tx("recap.year")
                Rectangle {
                    anchors.fill: parent
                    radius: 12
                    color: yearButton.hovered && yearButton.enabled_ ? Theme.glassFillHover : Theme.glassFill
                    border.color: Theme.line
                }
                Row {
                    id: yearLabel
                    anchors.centerIn: parent
                    spacing: 6
                    Caption {
                        text: recap.selectedYear > 0 ? String(recap.selectedYear) : Ui.tx("recap.year")
                        color: Theme.text
                    }
                    Icon {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "chevronDown"; size: 12; color: Theme.muted
                    }
                }
                onClicked: {
                    yearMenu.fit()
                    yearMenu.popup(width - yearMenu.implicitWidth, height + 5)
                }
                SmMenu {
                    id: yearMenu
                    onClosed: if (sheet.open) sheet.forceActiveFocus()
                    Instantiator {
                        model: recap.years
                        delegate: SmMenuItem {
                            required property var modelData
                            text: String(modelData)
                            tickColumn: true
                            tick: recap.selectedYear === modelData
                            onTriggered: recap.loadYear(modelData)
                        }
                        onObjectAdded: (index, item) => yearMenu.insertItem(index, item)
                        onObjectRemoved: (index, item) => yearMenu.removeItem(item)
                    }
                }
            }
            CloseCircle {
                iconSize: 16
                anchors.verticalCenter: parent.verticalCenter
                Accessible.name: Ui.tx("recap.close")
                onClicked: sheet.open = false
            }
        }
    }

    Item {
        id: panel
        width: parent.width
        height: Math.max(168, Math.min(422, sheet.height - 48 - sheet.pad * 2 - 94 - navigation.height))
        Rectangle {
            anchors.fill: parent
            radius: 18
            color: "#0dffffff"
        }
        Flickable {
            id: viewport
            anchors.fill: parent
            anchors.margins: 14
            contentHeight: slideBody.height
            boundsBehavior: Flickable.StopAtBounds
            flickableDirection: Flickable.VerticalFlick
            clip: true
            visible: sheet.ready
            Controls.ScrollBar.vertical: Controls.ScrollBar { policy: Controls.ScrollBar.AsNeeded }

            Loader {
                id: slideBody
                x: 8
                width: viewport.width - 16
                sourceComponent: viewport.visible ? sheet.slides[sheet.slide] : null
            }
        }

        PointHandler {
            id: hold
            enabled: sheet.ready
        }
        DragHandler {
            id: swipe
            target: null
            enabled: sheet.ready
            xAxis.enabled: true
            yAxis.enabled: false
            property real distance: 0
            onTranslationChanged: if (active) distance = activeTranslation.x
            onActiveChanged: {
                if (active) distance = 0
                else if (Math.abs(distance) >= 55) sheet.move(distance < 0 ? 1 : -1)
            }
        }
        TapHandler {
            enabled: sheet.ready
            onTapped: (point) => {
                if (point.position.x <= 20) sheet.move(-1)
                else if (point.position.x >= panel.width - 20) sheet.move(1)
            }
        }

        Column {
            anchors.centerIn: parent
            width: Math.min(parent.width - 40, 440)
            spacing: 16
            visible: !sheet.ready
            Heading {
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: recap.loading ? Ui.tx("recap.loading")
                                    : recap.empty ? Ui.tx("recap.empty")
                                    : recap.error || Ui.tx("recap.unavailable")
            }
            OutlineButton {
                anchors.horizontalCenter: parent.horizontalCenter
                visible: recap.available && recap.error !== ""
                text: Ui.tx("recap.retry")
                onClicked: recap.open()
            }
        }
    }

    Item {
        id: navigation
        width: parent.width
        height: 58
        Row {
            anchors { horizontalCenter: parent.horizontalCenter; bottom: parent.bottom }
            spacing: 8
            OutlineButton {
                width: 38
                Icon { anchors.centerIn: parent; name: "chevronLeft"; size: 18 }
                Accessible.name: Ui.tx("recap.previous")
                enabled_: sheet.ready && sheet.slide > 0
                onClicked: sheet.move(-1)
            }
            OutlineButton {
                width: 128
                visible: !Theme.simple
                Accessible.name: pauseLabel.text
                Row {
                    anchors.centerIn: parent
                    spacing: 7
                    Icon {
                        anchors.verticalCenter: parent.verticalCenter
                        name: sheet.paused ? "play" : "pause"
                        size: 16
                    }
                    Caption {
                        id: pauseLabel
                        color: Theme.text
                        text: sheet.paused ? Ui.tx("recap.resume") : Ui.tx("recap.pause")
                    }
                }
                enabled_: sheet.ready && sheet.progress < 1
                onClicked: sheet.paused = !sheet.paused
            }
            OutlineButton {
                width: 38
                Icon { anchors.centerIn: parent; name: "chevronRight"; size: 18 }
                Accessible.name: Ui.tx("recap.next")
                enabled_: sheet.ready && sheet.slide < sheet.slides.length - 1
                onClicked: sheet.move(1)
            }
        }
    }

    Component {
        id: totalsSlide
        Column {
            spacing: 18
            topPadding: 8
            bottomPadding: 12

            Grid {
                width: parent.width
                columns: 4
                spacing: 10
                Repeater {
                    model: [
                        { value: Ui.tx("recap.hoursValue", { n: sheet.story.totalHoursText }), label: Ui.tx("recap.watched"),
                          detail: Ui.tx("recap.daysValue", { n: sheet.story.totalDaysText }) },
                        { value: sheet.story.movies, label: Ui.tx("recap.movies") },
                        { value: sheet.story.episodes, label: Ui.tx("recap.episodes") },
                        { value: sheet.story.streak, label: Ui.tx("recap.streak") }
                    ]
                    delegate: Metric {
                        required property int index
                        required property var modelData
                        width: (parent.width - 30) / 4
                        value: String(modelData.value ?? 0)
                        label: modelData.label
                        detail: modelData.detail || ""
                        iconName: ["clock", "film", "screen", "fire"][index]
                        warm: index === 0 || (index === 3 && Number(modelData.value) > 0)
                    }
                }
            }

            BarChart {
                width: parent.width
                title: Ui.tx("recap.months")
                values: sheet.story.months || []
                labels: sheet.monthNames
                axisStep: 1
            }
            Shares {
                width: parent.width
                title: Ui.tx("recap.platforms")
                rows: sheet.story.devices || []
                labelPrefix: "device"
                columns: Math.min(3, Math.max(1, rows.length))
            }
        }
    }

    Component {
        id: tasteSlide
        Column {
            spacing: 18
            topPadding: 8
            bottomPadding: 12

            BarChart {
                width: parent.width
                title: Ui.tx("recap.rhythm")
                badge: sheet.story.dayBadge || ""
                values: sheet.story.hours || []
                labels: values.map((value, index) => String(index).padStart(2, "0"))
                axisStep: 3
            }

            Row {
                width: parent.width
                spacing: 16
                Column {
                    width: (parent.width - 16) / 2
                    spacing: 8
                    Shares { width: parent.width; title: Ui.tx("recap.genres"); rows: sheet.story.genres || [] }
                    Caption { visible: !(sheet.story.genres || []).length; text: Ui.tx("recap.noGenres") }
                    Shares { width: parent.width; title: Ui.tx("recap.quality"); rows: sheet.story.quality || []; labelPrefix: "quality" }
                }
                Column {
                    width: (parent.width - 16) / 2
                    spacing: 8
                    Shares { width: parent.width; title: Ui.tx("recap.audio"); rows: sheet.story.audio || []; labelPrefix: "audio" }
                    Shares {
                        width: parent.width
                        title: Ui.tx("recap.subtitles")
                        rows: [{ key: "", share: sheet.story.subtitleShare || 0, percentText: sheet.story.subtitlePercentText }]
                    }
                }
            }
        }
    }

    Component {
        id: togetherSlide
        Column {
            readonly property bool solo: !sheet.story.togetherSec && !(sheet.story.peers || []).length
                                        && !sheet.story.hostedRooms && !sheet.story.rouletteHits && !sheet.story.pollMatches
            spacing: 16
            topPadding: 8
            bottomPadding: 12

            Column {
                width: parent.width
                spacing: 12
                visible: parent.solo
                Icon { name: "sparkles"; size: 30; color: Theme.lamp }
                Heading { width: parent.width; text: Ui.tx("recap.solo"); font.pixelSize: 26 }
                Caption { width: parent.width; text: Ui.tx("recap.soloText") }
            }
            Grid {
                width: parent.width
                visible: !parent.solo
                columns: 4
                spacing: 10
                Repeater {
                    model: [
                        { value: Ui.tx("recap.hoursValue", { n: sheet.story.displayTogetherHoursText }), label: Ui.tx("recap.together") },
                        { value: sheet.story.hostedRooms, label: Ui.tx("recap.rooms") },
                        { value: sheet.story.rouletteHits, label: Ui.tx("recap.roulette") },
                        { value: sheet.story.pollMatches, label: Ui.tx("recap.polls") }
                    ]
                    delegate: Metric {
                        required property int index
                        required property var modelData
                        width: (parent.width - 30) / 4
                        value: String(modelData.value ?? 0)
                        label: modelData.label
                        iconName: ["people", "subs", "dice", "list"][index]
                        warm: index === 0
                    }
                }
            }
            Heading { visible: (sheet.story.peers || []).length > 0; text: Ui.tx("recap.peers") }
            Repeater {
                model: sheet.story.peers || []
                delegate: Rectangle {
                    id: peer
                    required property var modelData
                    property bool hiddenPeer: !modelData.uid
                    width: parent.width
                    height: 54
                    radius: 10
                    color: Theme.glassFill
                    Avatar {
                        id: face
                        x: 8
                        anchors.verticalCenter: parent.verticalCenter
                        visible: !peer.hiddenPeer
                        url: visible ? peer.modelData.avatar || "" : ""
                        name: peer.modelData.name || ""
                    }
                    Rectangle {
                        x: face.x
                        anchors.verticalCenter: parent.verticalCenter
                        width: face.size; height: width; radius: width / 2
                        visible: peer.hiddenPeer
                        color: Theme.line2
                        Icon { anchors.centerIn: parent; name: "people"; size: 17; color: Theme.text }
                    }
                    Caption {
                        anchors { left: face.right; leftMargin: 12; right: peerHours.left; rightMargin: 8; verticalCenter: parent.verticalCenter }
                        text: peer.hiddenPeer ? Ui.tx("recap.privatePeer") : peer.modelData.name || ""
                        color: Theme.text
                        wrapMode: Text.NoWrap
                        elide: Text.ElideRight
                    }
                    Caption {
                        id: peerHours
                        anchors { right: parent.right; rightMargin: 12; verticalCenter: parent.verticalCenter }
                        text: Ui.tx("recap.hoursValue", { n: peer.modelData.hoursText })
                        color: Theme.lamp
                    }
                }
            }
        }
    }

    Component {
        id: topSlide
        Column {
            id: topSlideItem
            readonly property var archetype: sheet.story.archetype || ({})
            readonly property bool allowActions: !recap.exporting && !recap.busyPrivacy
            spacing: 10
            topPadding: 8
            bottomPadding: 12

            Heading {
                width: parent.width
                text: parent.archetype.title || ""
                color: sheet.gold
                Icon {
                    x: parent.paintedWidth + 8
                    visible: x + width <= parent.width
                    name: "sparkles"; size: 26; color: sheet.gold
                }
                font.pixelSize: 26
            }
            Caption { width: parent.width; visible: text !== ""; text: parent.archetype.caption || "" }
            Heading { visible: (sheet.story.topTitles || []).length > 0; text: Ui.tx("recap.top") }

            Row {
                width: parent.width
                spacing: 12
                Repeater {
                    model: sheet.story.topTitles || []
                    delegate: Rectangle {
                        id: titleCard
                        required property int index
                        required property var modelData
                        width: (parent.width - 24) / 3
                        height: 152
                        radius: 12
                        color: Theme.glassFill
                        border.color: Theme.glassEdge

                        Rectangle {
                            id: art
                            x: 1; y: 1
                            width: parent.width - 2; height: 94; radius: 11
                            color: titleCard.index === 0 ? "#483721" : "#302b48"
                            RoundedImage {
                                id: poster
                                anchors.fill: parent
                                radius: art.radius
                                visible: status === Image.Ready
                                source: titleCard.modelData.posterPath
                                        ? "image://suslik/tmp:api/poster/img/w342/" + titleCard.modelData.posterPath : ""
                            }
                            Rectangle {
                                x: 9; y: 9
                                width: 23; height: 23; radius: 7
                                color: [sheet.gold, sheet.violet, "#ee9959"][titleCard.index]
                                Caption { anchors.centerIn: parent; text: String(titleCard.index + 1); color: Theme.lampInk }
                            }
                        }
                        Column {
                            anchors { left: parent.left; leftMargin: 10; right: parent.right; rightMargin: 8; top: art.bottom; topMargin: 6 }
                            spacing: 2
                            Caption {
                                width: parent.width
                                text: titleCard.modelData.title || ""
                                color: Theme.text
                                font.weight: Font.DemiBold
                                maximumLineCount: 1
                                elide: Text.ElideRight
                            }
                            Caption { visible: text !== ""; text: titleCard.modelData.year ? String(titleCard.modelData.year) : "" }
                        }
                        Row {
                            anchors { right: parent.right; bottom: parent.bottom; margins: 5 }
                            spacing: 4
                            Badge {
                                visible: Number(titleCard.modelData.rewatchCount) > 0
                                text: "×" + titleCard.modelData.rewatchCount
                                Accessible.name: Ui.tx("recap.rewatch")
                            }
                            Rectangle {
                                visible: Number(titleCard.modelData.isFavoriteYear) > 0
                                width: 26; height: 24; radius: 7
                                color: "#3d3021"
                                Accessible.name: Ui.tx("recap.favorite")
                                Icon { anchors.centerIn: parent; name: "star"; size: 14; filled: true; color: Theme.lamp }
                            }
                        }
                    }
                }
            }

            Flow {
                width: parent.width
                spacing: 8
                LampButton {
                    text: Ui.tx("recap.download")
                    enabled_: topSlideItem.allowActions
                    onClicked: {
                        const folder = String(StandardPaths.writableLocation(StandardPaths.PicturesLocation))
                        if (folder !== "") picker.currentFolder = folder
                        picker.currentFile = folder.replace(/\/$/, "") + "/suslik-recap-" + recap.selectedYear + ".png"
                        picker.open()
                    }
                }
                OutlineButton {
                    visible: recap.canShareChannel
                    text: Ui.tx("recap.share")
                    enabled_: topSlideItem.allowActions
                    onClicked: recap.shareDiscord(false)
                }
                OutlineButton {
                    visible: party.inRoom && recap.canShareVoice
                    text: Ui.tx("recap.shareVoice")
                    enabled_: topSlideItem.allowActions
                    onClicked: recap.shareDiscord(true)
                }
            }
            Caption {
                width: parent.width
                visible: text !== ""
                text: recap.exporting ? Ui.tx("recap.drawing") : recap.toast
                color: recap.toastError ? Theme.bad : recap.exporting ? Theme.muted : Theme.ok
            }
        }
    }

    component Heading: Text {
        color: Theme.text
        font.family: Theme.unbounded
        font.weight: Font.DemiBold
        font.pixelSize: 17
        wrapMode: Text.WordWrap
        textFormat: Text.PlainText
    }
    component Caption: Text {
        color: Theme.muted
        font.family: Theme.onest
        font.pixelSize: 14
        wrapMode: Text.WordWrap
        textFormat: Text.PlainText
    }
    component Badge: Rectangle {
        id: badge
        property alias text: label.text
        property string symbol
        implicitWidth: label.implicitWidth + (symbol ? 34 : 14)
        implicitHeight: 24
        radius: 12
        border.color: "#40ffc16d"
        color: "#30ffaf4e"
        Row {
            anchors.centerIn: parent
            spacing: 5
            Icon { visible: !!badge.symbol; name: badge.symbol; color: sheet.gold; size: 15 }
            Caption { id: label; color: sheet.gold; font.pixelSize: 13 }
        }
    }
    component Metric: Rectangle {
        id: metric
        property string value
        property string label
        property string detail
        property string iconName
        property bool warm
        height: 94
        color: warm ? "#20ffac53" : "#10ffffff"
        border.color: warm ? "#48ffbb74" : "#28ffffff"
        radius: 14
        Icon {
            anchors { top: parent.top; right: parent.right; margins: 14 }
            visible: !streakBadge.visible
            name: metric.iconName
            size: 23
            color: metric.warm ? sheet.gold : sheet.violet
        }
        Badge {
            id: streakBadge
            visible: metric.iconName === "fire" && metric.warm
            anchors { top: parent.top; right: parent.right; margins: 13 }
            symbol: "fire"
            text: Ui.tx("recap.streakBadge")
        }
        Column {
            anchors { fill: parent; margins: 13 }
            spacing: 3
            Heading {
                width: parent.width - (streakBadge.visible ? streakBadge.width + 4 : 27)
                text: metric.value
                color: metric.warm ? sheet.gold : Theme.text
                font.pixelSize: 25
                fontSizeMode: Text.HorizontalFit
                minimumPixelSize: 12
                wrapMode: Text.NoWrap
            }
            Caption { width: parent.width; text: metric.label }
            Caption { width: parent.width; visible: text !== ""; text: metric.detail; font.pixelSize: 12 }
        }
    }
    component BarChart: Column {
        id: chart
        property string title
        property string badge
        property var values: []
        property var labels: []
        property int axisStep: 1
        readonly property bool monthly: axisStep === 1
        readonly property real peak: Math.max(0, ...values)
        spacing: 7
        Row {
            width: parent.width
            spacing: 10
            Heading { anchors.verticalCenter: parent.verticalCenter; text: chart.title }
            Badge { visible: chart.badge !== ""; text: chart.badge }
        }
        Item {
            id: plot
            width: parent.width
            height: chart.monthly ? 147 : 78
            readonly property real step: width / Math.max(1, chart.values.length)
            readonly property real axisY: height - 22
            Repeater {
                model: chart.monthly ? 5 : 0
                Rectangle {
                    required property int index
                    y: plot.axisY - index * 27
                    width: plot.width; height: 1; color: "#1affffff"
                }
            }
            Repeater {
                model: chart.values
                delegate: Item {
                    id: bin
                    required property int index
                    required property var modelData
                    readonly property bool hot: chart.peak > 0 && (chart.monthly ? index === chart.values.indexOf(chart.peak) : modelData >= chart.peak * .65)
                    x: index * plot.step
                    width: plot.step
                    height: plot.height
                    HoverHandler { id: hover }
                    Controls.ToolTip.visible: hover.hovered
                    Controls.ToolTip.text: (chart.monthly ? sheet.fullMonths[index] : chart.labels[index] + ":00")
                                           + " · " + Ui.tx("recap.hoursValue", { n: (modelData / 3600).toLocaleString(Qt.locale("ru"), "f", 1) })
                    Rectangle {
                        visible: chart.monthly && bin.index > 0
                        y: plot.axisY - 108
                        width: 1; height: 108; color: "#14ffffff"
                    }
                    Caption {
                        anchors { bottom: parent.bottom; horizontalCenter: parent.horizontalCenter }
                        text: chart.labels[bin.index] || ""
                        visible: bin.index % chart.axisStep === 0
                        font.pixelSize: 11
                    }
                    Rectangle {
                        anchors.horizontalCenter: parent.horizontalCenter
                        y: plot.axisY - height
                        width: chart.monthly ? Math.min(35, parent.width * .55) : parent.width - 4
                        height: chart.peak > 0 ? (chart.monthly ? 96 : 56) * bin.modelData / chart.peak : 0
                        radius: chart.monthly ? 8 : 4
                        border.color: "#55ffffff"
                        Repeater {
                            model: 4
                            Rectangle {
                                required property int index
                                anchors.fill: parent
                                anchors.margins: -(index + 1) * 2
                                visible: parent.height > 4
                                radius: parent.radius + index * 2
                                color: bin.hot ? "#ffac40" : "#b47bff"
                                opacity: .048 - index * .01
                            }
                        }
                        gradient: Gradient {
                            GradientStop { position: 0; color: bin.hot ? "#ffd477" : "#ce99ff" }
                            GradientStop { position: 1; color: bin.hot ? "#f39239" : "#7441e0" }
                        }
                    }
                }
            }
            Badge {
                visible: chart.monthly && chart.peak > 0
                readonly property int peakIndex: chart.values.indexOf(chart.peak)
                x: Math.max(0, Math.min(plot.width - width, (peakIndex + .5) * plot.step - width / 2))
                text: Ui.tx("recap.peak") + " · " + (sheet.fullMonths[peakIndex] || "")
            }
        }
    }
    component Shares: Column {
        id: shares
        property string title
        property var rows: []
        property string labelPrefix
        property int columns: 1
        visible: rows.length > 0
        spacing: 7
        Heading { text: shares.title; font.pixelSize: 16 }
        Grid {
            width: parent.width
            columns: shares.columns
            columnSpacing: 22
            rowSpacing: 6
            Repeater {
                model: shares.rows
                delegate: Column {
                    id: share
                    required property var modelData
                    width: (shares.width - 22 * (shares.columns - 1)) / shares.columns
                    spacing: 3
                    Row {
                        width: parent.width
                        Icon {
                            id: deviceIcon
                            visible: shares.labelPrefix === "device"
                            width: 21; size: 16
                            fillMode: Image.PreserveAspectFit
                            color: sheet.violet
                            name: share.modelData.key === "web" ? "window"
                                  : share.modelData.key === "discord" ? "people" : "screen"
                        }
                        Caption {
                            width: parent.width - pct.implicitWidth - (deviceIcon.visible ? 21 : 0)
                            text: shares.labelPrefix === "" ? share.modelData.key
                                  : Ui.tx("recap." + shares.labelPrefix + "." + share.modelData.key)
                            wrapMode: Text.NoWrap
                            elide: Text.ElideRight
                        }
                        Caption { id: pct; text: share.modelData.percentText || "0%"; color: Theme.text }
                    }
                    Rectangle {
                        width: parent.width
                        height: shares.columns > 1 ? 8 : 5
                        radius: 4
                        color: Theme.line2
                        Rectangle {
                            width: parent.width * Math.min(1, Math.max(0, share.modelData.share || 0))
                            height: parent.height; radius: 4
                            gradient: Gradient {
                                orientation: Gradient.Horizontal
                                GradientStop { position: 0; color: "#7644e9" }
                                GradientStop { position: 1; color: sheet.violet }
                            }
                        }
                    }
                }
            }
        }
    }
}
