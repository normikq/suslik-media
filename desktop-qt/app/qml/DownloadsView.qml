import QtQuick
import QtQuick.Layouts
import QtQuick.Controls.Basic as Controls
import Suslik.Native

Item {
    id: view
    required property DownloadsModel downloads
    signal alternativeRequested(var id, string title, string year)
    signal error(string message)

    Connections {
        target: view.downloads
        function onActionFailed(message) { view.error(message) }
    }

    ListView {
        id: list
        anchors { fill: parent; margins: 28 }
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        spacing: 10
        model: view.downloads
        Controls.ScrollBar.vertical: Controls.ScrollBar {}

        header: Column {
            width: list.width - 12
            spacing: 12
            RowLayout {
                width: parent.width
                spacing: 14
                Rectangle {
                    Layout.preferredWidth: 48; Layout.preferredHeight: 48
                    radius: 12; color: "#221D35"
                    Icon { anchors.centerIn: parent; name: "download"; size: 23; color: Theme.accent }
                }
                Column {
                    Layout.fillWidth: true
                    spacing: 5
                    Text {
                        text: Ui.tx("downloads.title")
                        color: Theme.text; font.family: Theme.unbounded; font.pixelSize: 24; font.bold: true
                        Accessible.role: Accessible.Heading
                    }
                    Text {
                        visible: text !== ""
                        text: view.downloads.summary
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
                    }
                }
            }
            RowLayout {
                visible: view.downloads.error !== ""
                width: parent.width
                Text {
                    Layout.fillWidth: true
                    text: view.downloads.error
                    textFormat: Text.PlainText
                    wrapMode: Text.Wrap
                    color: Theme.bad; font.family: Theme.onest; font.pixelSize: 13
                }
                OutlineButton { text: Ui.tx("downloads.refresh"); onClicked: view.downloads.refresh() }
            }
            Text {
                visible: view.downloads.legacy && view.downloads.count > 0
                width: parent.width
                text: Ui.tx("downloads.legacy")
                wrapMode: Text.Wrap
                color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
            }
            Rectangle {
                width: parent.width
                height: placeholder.implicitHeight + 40
                visible: view.downloads.count === 0 && (view.downloads.loaded || view.downloads.error === "")
                radius: 12; color: Theme.booth; border.color: Theme.line
                Column {
                    id: placeholder
                    width: parent.width - 40
                    anchors.centerIn: parent
                    spacing: 7
                    Text {
                        anchors.horizontalCenter: parent.horizontalCenter
                        text: view.downloads.loaded ? Ui.tx("downloads.empty") : Ui.tx("downloads.loading")
                        color: Theme.text; font.family: Theme.onest; font.pixelSize: 17; font.weight: Font.DemiBold
                    }
                    Text {
                        visible: view.downloads.loaded
                        width: parent.width
                        text: Ui.tx("downloads.empty_detail")
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
                        horizontalAlignment: Text.AlignHCenter; wrapMode: Text.Wrap
                    }
                }
            }
            Item { width: 1; height: 8 }
        }

        delegate: Rectangle {
            id: row
            required property var job
            readonly property bool problem: job.failed
            readonly property color stateColor: problem ? "#F2C284" : job.state === "active" ? Theme.accentHover : "#C3CEE9"
            readonly property string stateLabel: Ui.tx("downloads." + (job.retrying ? "searching" : job.state))
            readonly property int percent: Math.floor(job.progress * 100)
            width: list.width - 12
            height: Math.max(poster.height, details.implicitHeight) + 28
            radius: 12; color: Theme.booth; border.color: problem ? "#493A35" : Theme.line

            Rectangle {
                id: poster
                x: 14; y: 14
                width: 68; height: 101
                radius: 7; color: Theme.glassFill
                Icon { anchors.centerIn: parent; name: "film"; size: 25; color: Theme.dim }
                RoundedImage {
                    anchors.fill: parent; radius: poster.radius
                    source: row.job.poster ? "image://suslik" + row.job.poster : ""
                    sourceSize: Qt.size(138, 204)
                }
            }

            ColumnLayout {
                id: details
                anchors { left: poster.right; leftMargin: 15; right: parent.right; rightMargin: 14; top: parent.top; topMargin: 14 }
                spacing: 6
                RowLayout {
                    Layout.fillWidth: true
                    Layout.bottomMargin: 3
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 3
                        Text {
                            Layout.fillWidth: true
                            text: row.job.title; textFormat: Text.PlainText; elide: Text.ElideRight
                            color: Theme.text; font.family: Theme.onest; font.pixelSize: 17; font.weight: Font.DemiBold
                        }
                        Text {
                            Layout.fillWidth: true
                            visible: text !== ""
                            text: row.job.subtitle
                            color: Theme.muted; font.family: Theme.onest; font.pixelSize: 12; elide: Text.ElideRight
                        }
                    }
                    Rectangle {
                        Layout.alignment: Qt.AlignTop
                        Layout.preferredWidth: status.implicitWidth + 26
                        Layout.preferredHeight: 24
                        radius: 6
                        color: row.problem ? "#392C26" : row.job.state === "active" ? "#27213D" : "#252B3A"
                        Rectangle { x: 8; anchors.verticalCenter: parent.verticalCenter; width: 5; height: 5; radius: 3; color: row.stateColor }
                        Text {
                            id: status
                            x: 18; anchors.verticalCenter: parent.verticalCenter
                            text: row.stateLabel
                            color: row.stateColor; font.family: Theme.onest; font.pixelSize: 12; font.weight: Font.DemiBold
                        }
                    }
                }
                RowLayout {
                    Layout.fillWidth: true
                    visible: row.job.bytes !== "" || row.percent >= 0
                    Text {
                        Layout.fillWidth: true
                        text: row.job.bytes
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
                    }
                    Text {
                        visible: row.percent >= 0
                        text: row.percent + "%"
                        color: Theme.text; font.family: Theme.onest; font.pixelSize: 16; font.weight: Font.DemiBold
                    }
                }
                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 6
                    radius: 3; color: "#303040"
                    Accessible.role: Accessible.ProgressBar
                    Accessible.name: row.job.title
                    Accessible.description: row.percent >= 0 ? row.percent + "%" : row.stateLabel
                    Rectangle {
                        width: parent.width * Math.max(0, row.job.progress)
                        height: parent.height; radius: 3
                        color: row.problem ? "#D6A467" : Theme.accent
                        gradient: Gradient {
                            orientation: Gradient.Horizontal
                            GradientStop { position: 0; color: row.problem ? "#B3814A" : "#8B70ED" }
                            GradientStop { position: 1; color: row.problem ? "#EBC185" : "#C0AFFF" }
                        }
                        Behavior on width { enabled: !Theme.simple; NumberAnimation { duration: 240 } }
                    }
                }
                Text {
                    Layout.fillWidth: true
                    visible: text !== ""
                    text: {
                        if (row.job.retrying) return Ui.tx("downloads.retrying")
                        if (row.job.state === "noSeeds") return Ui.tx(row.job.hasPartial ? "downloads.no_seeds_partial" : "downloads.no_seeds_detail")
                        if (row.job.state === "failed") return row.job.providerStatus
                        if (row.job.state === "searching") return Ui.tx("downloads.searching_detail")
                        if (row.job.speed === "") return ""
                        const speed = Ui.tx("downloads.speed", { value: row.job.speed })
                        return row.job.eta === "" ? speed : speed + " · " + Ui.tx("downloads.eta", { n: row.job.eta })
                    }
                    textFormat: Text.PlainText
                    wrapMode: Text.Wrap
                    color: row.problem ? "#E1C4A4" : Theme.muted
                    font.family: Theme.onest; font.pixelSize: 13
                }
                Flow {
                    Layout.fillWidth: true
                    Layout.topMargin: 3
                    layoutDirection: row.problem ? Qt.LeftToRight : Qt.RightToLeft
                    spacing: 7
                    LampButton {
                        visible: row.problem
                        enabled_: !row.job.busy && row.job.name !== ""
                        icon: "search"
                        text: Ui.tx("downloads.alternative")
                        onClicked: view.alternativeRequested(row.job.id, row.job.title, row.job.year)
                    }
                    OutlineButton {
                        visible: row.job.canRetry
                        enabled_: !row.job.busy
                        text: Ui.tx("downloads.retry")
                        onClicked: view.downloads.retry(row.job.id)
                    }
                    OutlineButton {
                        visible: row.job.canCancel
                        enabled_: !row.job.busy
                        text: Ui.tx("library.otmenit")
                        onClicked: {
                            confirm.downloadId = row.job.id
                            confirm.title = row.job.title
                            confirm.detail = row.job.ownerKnown
                                ? Ui.tx(row.job.canManage ? "downloads.cancel_detail" : "downloads.cancel_personal_detail")
                                : ""
                            confirm.open = true
                        }
                    }
                }
            }
        }
    }

    Sheet {
        id: confirm
        maxWidth: 445
        property var downloadId
        property string title
        property string detail
        onDismissed: open = false
        Column {
            width: parent.width
            spacing: 14
            Text {
                width: parent.width
                text: Ui.tx("downloads.cancel_title", { title: confirm.title })
                textFormat: Text.PlainText; wrapMode: Text.Wrap
                color: Theme.text; font.family: Theme.onest; font.pixelSize: 18; font.weight: Font.DemiBold
            }
            Text {
                width: parent.width
                visible: text !== ""
                text: confirm.detail
                wrapMode: Text.Wrap
                color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
            }
            Row {
                anchors.right: parent.right
                spacing: 8
                OutlineButton { text: Ui.tx("downloads.back"); onClicked: confirm.open = false }
                LampButton {
                    text: Ui.tx("downloads.cancel_action")
                    onClicked: {
                        confirm.open = false
                        view.downloads.cancel(confirm.downloadId)
                    }
                }
            }
        }
    }
}
