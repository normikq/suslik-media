import QtQuick

// Кнопка-«таблетка» высотой 36 со значком (Controls.kt: PillButton).
Btn {
    id: b
    property string text
    property string icon
    property string trailingIcon
    property real iconRotation: 0
    property bool active: false
    hoverUp: 1.02
    implicitWidth: row.implicitWidth + 28
    implicitHeight: 36
    readonly property color fg: active ? Theme.accentHover : hovered ? "white" : "#D6DBE4"
    Rectangle {
        anchors.fill: parent
        radius: 18
        color: b.active ? Theme.accentSoft : b.hovered ? Theme.glassFillHover : Theme.film
        border.color: b.active || b.hovered ? "#3E475C" : "#242A38"
        Behavior on color { ColorAnimation { duration: Theme.simple ? 0 : 200 } }
        Behavior on border.color { ColorAnimation { duration: Theme.simple ? 0 : 200 } }
    }
    Row {
        id: row
        anchors.centerIn: parent
        spacing: 6
        Icon {
            visible: b.icon !== ""
            name: b.icon; size: 14; rotation: b.iconRotation
            color: b.active ? Theme.accentHover : Theme.muted
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            visible: b.text !== ""
            text: b.text
            color: b.fg
            font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13
            anchors.verticalCenter: parent.verticalCenter
            Behavior on color { ColorAnimation { duration: Theme.simple ? 0 : 200 } }
        }
        Icon {
            visible: b.trailingIcon !== ""
            name: b.trailingIcon; size: 12
            color: Theme.muted
            anchors.verticalCenter: parent.verticalCenter
        }
    }
}
