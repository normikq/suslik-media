import QtQuick

// Главная кнопка: синяя, белый текст (Controls.kt: LampButton).
Btn {
    id: b
    property string text
    property string icon: ""
    property bool busy: false
    implicitWidth: contents.implicitWidth + 32
    implicitHeight: Math.max(38, label.implicitHeight + 18)
    opacity: enabled_ ? 1 : 0.55
    Rectangle {
        anchors.fill: parent
        radius: 12
        color: b.hovered && b.enabled_ ? Theme.accentHover : Theme.accent
        border.color: b.hovered && b.enabled_ ? Theme.accentHover : Theme.accentEdge
        Behavior on color { ColorAnimation { duration: 200 } }
        Behavior on border.color { ColorAnimation { duration: 240 } }
    }
    Row {
        id: contents
        anchors.centerIn: parent
        spacing: 8
        Icon {
            visible: b.icon !== ""
            name: b.icon
            size: 14
            color: Theme.accentInk
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            id: label
            text: b.text
            color: Theme.accentInk
            font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 15
        }
    }
}
