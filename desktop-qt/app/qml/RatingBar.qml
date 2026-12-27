import QtQuick

Row {
    id: bar
    signal picked(int score)
    property int selected: 0
    property color selectedColor: "#FFD26E"
    spacing: 4
    Repeater {
        model: 10
        Btn {
            id: scoreButton
            required property int index
            readonly property bool chosen: bar.selected === index + 1
            width: (bar.width - 9 * bar.spacing) / 10
            height: 34
            hoverUp: 1
            onClicked: bar.picked(index + 1)
            Rectangle {
                anchors.fill: parent
                radius: 7
                color: scoreButton.chosen ? bar.selectedColor : scoreButton.hovered ? Theme.glassFillHover : Theme.film
                border.color: scoreButton.chosen ? bar.selectedColor : Theme.glassEdge
            }
            Text {
                anchors.centerIn: parent
                text: scoreButton.index + 1
                color: scoreButton.chosen ? "#251900" : Theme.text
                font.family: Theme.onest
                font.weight: Font.DemiBold
            }
            Accessible.name: Ui.tx("mine_tabs.score") + " " + (index + 1)
        }
    }
}
