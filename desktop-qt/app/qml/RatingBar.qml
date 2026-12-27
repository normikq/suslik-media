import QtQuick

Item {
    id: bar
    signal picked(int score)
    property int selected: 0
    property color selectedColor: "#FFD26E"
    property bool compact: false
    implicitHeight: 34

    Rectangle {
        anchors.fill: parent
        visible: bar.compact
        radius: 8
        color: "#282D3C"
    }

    Row {
        anchors.fill: parent
        anchors.margins: bar.compact ? 3 : 0
        spacing: bar.compact ? 2 : 4
        Repeater {
            id: scores
            model: 10
            Btn {
                id: scoreButton
                required property int index
                readonly property bool chosen: bar.selected === index + 1
                width: Math.max(0, (parent.width - 9 * parent.spacing) / 10)
                height: parent.height
                hoverUp: 1
                activeFocusOnTab: true
                onClicked: bar.picked(index + 1)
                Keys.onLeftPressed: if (index > 0) scores.itemAt(index - 1).forceActiveFocus()
                Keys.onRightPressed: if (index < 9) scores.itemAt(index + 1).forceActiveFocus()
                Keys.onReturnPressed: clicked()
                Keys.onSpacePressed: clicked()
                Rectangle {
                    anchors.fill: parent
                    radius: 7
                    color: scoreButton.chosen ? bar.selectedColor : scoreButton.hovered || scoreButton.activeFocus
                        ? (bar.compact ? "#3A4052" : Theme.glassFillHover) : (bar.compact ? "transparent" : Theme.film)
                    border.color: scoreButton.activeFocus ? Theme.accent : scoreButton.chosen ? bar.selectedColor
                        : bar.compact ? "transparent" : Theme.glassEdge
                    Behavior on color { ColorAnimation { duration: Theme.simple ? 0 : 140 } }
                    Behavior on border.color { ColorAnimation { duration: Theme.simple ? 0 : 140 } }
                }
                Row {
                    anchors.centerIn: parent
                    spacing: 3
                    Icon {
                        visible: bar.compact && scoreButton.chosen && scoreButton.width >= 37
                        anchors.verticalCenter: parent.verticalCenter
                        name: "star"; size: 12; color: "#251900"; filled: true
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: scoreButton.index + 1
                        color: scoreButton.chosen ? "#251900" : Theme.text
                        font.family: Theme.onest
                        font.pixelSize: 13
                        font.weight: !bar.compact || scoreButton.chosen ? Font.DemiBold : Font.Normal
                    }
                }
                Accessible.role: Accessible.RadioButton
                Accessible.checkable: true
                Accessible.checked: chosen
                Accessible.name: Ui.tx("mine_tabs.score") + " " + (index + 1)
                Accessible.onPressAction: clicked()
            }
        }
    }
}
