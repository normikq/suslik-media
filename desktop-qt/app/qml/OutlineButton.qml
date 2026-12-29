import QtQuick

// Вторая кнопка: тёмная с рамкой (Controls.kt: OutlineButton).
Btn {
    id: b
    property string text
    property real cornerRadius: 12
    property real horizontalPadding: 14
    hoverUp: 1.02
    implicitWidth: label.implicitWidth + horizontalPadding * 2
    implicitHeight: Math.max(38, label.implicitHeight + 18)
    opacity: enabled_ ? 1 : 0.55
    Rectangle {
        anchors.fill: parent
        radius: b.cornerRadius
        color: b.hovered ? Theme.glassFillHover : Theme.glassFill
        border.color: b.hovered ? Theme.glassEdgeHover : Theme.line
        Behavior on color { ColorAnimation { duration: 200 } }
        Behavior on border.color { ColorAnimation { duration: 200 } }
    }
    Text {
        id: label
        anchors.centerIn: parent
        text: b.text
        color: "white"
        font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 14
    }
}
