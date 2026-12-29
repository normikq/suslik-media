import QtQuick
import QtQuick.Controls.Basic as C

// Строка вида «Список» (LibraryView.kt: ListRow); правая кнопка — то же меню, что у плитки.
Btn {
    id: row
    property var t: ({})
    property var page
    property var menu: null       // общее TileMenu страницы (одно на все строки)
    hoverUp: 1
    height: 96
    acceptedButtons: Qt.LeftButton | Qt.RightButton
    onClicked: if (t.canPlay) { Theme.fromContinue = false; page.open(t.id) }
    onRightClicked: (x, y) => { if (menu) { menu.t = row.t; menu.page = row.page; menu.openAt(row.parent || row, (row.parent ? row.x : 0) + x + 2, (row.parent ? row.y : 0) + y + 2) } }
    Rectangle {
        anchors.fill: parent
        radius: 12
        color: row.hovered ? "#191E2A" : "#141821"
        border.color: row.hovered ? "#343B4C" : "#272D3B"
        Behavior on color { ColorAnimation { duration: 200 } }
    }
    Item {
        id: thumb
        x: 14; y: 10; width: 52; height: parent.height - 20
        Rectangle { anchors.fill: parent; radius: 8; color: "#222735" }
        Text { anchors.centerIn: parent; visible: img.status !== Image.Ready; text: "▶"; color: Theme.muted; font.pixelSize: 16 }
        RoundedImage {
            id: img
            anchors.fill: parent
            radius: 8
            source: row.t.poster ? "image://suslik" + row.t.poster : ""
            sourceSize: Qt.size(104, 152)
        }
    }
    Column {
        anchors { left: thumb.right; leftMargin: 16; right: badge.left; rightMargin: 12; verticalCenter: parent.verticalCenter }
        Text { width: parent.width; elide: Text.ElideRight; text: row.t.title || ""; color: "white"; font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 17 }
        Text { topPadding: 2; width: parent.width; elide: Text.ElideRight; text: row.t.subtitle || ""; color: Theme.muted; font.family: Theme.onest; font.pixelSize: 14 }
        Text { topPadding: 3; width: parent.width; elide: Text.ElideRight; text: row.t.specs1 || ""; color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13 }
        Text { topPadding: 1; width: parent.width; elide: Text.ElideRight; text: row.t.specs2 || ""; color: "#7A8294"; font.family: Theme.onest; font.pixelSize: 12 }
    }
    Rectangle {
        id: badge
        visible: !row.t.ready && !!row.t.listStatus
        anchors { right: actions.left; rightMargin: visible ? 12 : 0; verticalCenter: parent.verticalCenter }
        width: visible ? Math.min(bt.implicitWidth + 18, row.width * 0.25) : 0
        height: bt.implicitHeight + 8
        radius: 6; color: "#181B24"; border.color: "#2A3040"
        Text { id: bt; anchors.centerIn: parent; width: Math.max(0, parent.width - 18); elide: Text.ElideRight; text: row.t.listStatus || ""; color: "white"; font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 12 }
    }
    Row {
        id: actions
        anchors { right: parent.right; rightMargin: 16; verticalCenter: parent.verticalCenter }
        spacing: 12
        ListAction {
            icon: "bookmark"
            selected: !!row.t.ownMine
            label: Ui.tx(selected ? "library.det_iz_moey_mediateki" : "library.det_v_moyu_mediateku")
            onClicked: lib.setMine(row.t.id, !row.t.ownMine)
        }
        ListAction {
            icon: "star"
            selected: !!row.t.ownFavorite
            label: Ui.tx(selected ? "library.det_iz_izbrannogo" : "library.det_v_izbrannoe")
            onClicked: lib.setFavorite(row.t.id, !row.t.ownFavorite)
        }
        ListAction {
            icon: "play"
            label: Ui.tx("library.smotret")
            enabled_: !!row.t.canPlay
            onClicked: { Theme.fromContinue = false; row.page.open(row.t.id) }
        }
    }

    component ListAction: Btn {
        id: action
        required property string icon
        required property string label
        property bool selected: false
        width: 34; height: 34; hoverUp: 1
        opacity: enabled_ ? 1 : 0.5
        Accessible.role: Accessible.Button
        Accessible.name: label
        Accessible.onPressAction: if (enabled_) clicked()
        C.ToolTip.visible: hovered && enabled_
        C.ToolTip.delay: 450
        C.ToolTip.text: label
        Rectangle {
            anchors.fill: parent
            radius: 8
            color: action.selected ? "#2C2840" : action.hovered && action.enabled_ ? "#2A3040" : "#232938"
            border.color: action.selected ? "#51486C" : action.hovered && action.enabled_ ? "#4A5369" : "#353D50"
        }
        Icon {
            anchors.centerIn: parent
            name: action.icon; filled: action.selected; size: 18
            color: action.selected ? Theme.accentHover : action.hovered && action.enabled_ ? Theme.text : Theme.muted
        }
    }
}
