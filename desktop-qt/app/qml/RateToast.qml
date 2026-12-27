import QtQuick

Rectangle {
    id: toast
    width: Math.min(390, parent.width - 48)
    height: inner.implicitHeight + 32
    radius: 15
    color: Theme.sheet
    border.color: Theme.sheetEdge
    property var entry: ratingsModel.prompt

    CloseCircle { anchors.right: parent.right; onClicked: ratingsModel.dismiss() }
    Column {
        id: inner
        anchors { left: parent.left; right: parent.right; top: parent.top; margins: 16 }
        spacing: 12
        Text {
            width: parent.width - 38
            wrapMode: Text.Wrap
            text: Ui.tx("mine_tabs.prompt", { title: toast.entry.title || "" })
            textFormat: Text.PlainText
            color: Theme.text
            font.family: Theme.onest
            font.pixelSize: 15
        }
        RatingBar {
            width: parent.width
            onPicked: score => ratingsModel.rate(toast.entry.tid, score, toast.entry.title)
        }
    }
}
