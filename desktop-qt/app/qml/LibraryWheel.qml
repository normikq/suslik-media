import QtQuick

WheelHandler {
    id: wheel
    required property Flickable viewport
    property real destination: 0
    target: null
    acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad

    function stop() { scroll.stop() }

    onWheel: event => {
        const pixels = event.pixelDelta.y
        const delta = pixels || event.angleDelta.y / 120 * 110
        if (!delta) {
            event.accepted = false
            return
        }
        viewport.cancelFlick()
        const top = viewport.originY - viewport.topMargin
        const bottom = top + Math.max(0, viewport.contentHeight + viewport.topMargin
                                       + viewport.bottomMargin - viewport.height)
        const base = !pixels && scroll.running ? destination : viewport.contentY
        destination = Math.max(top, Math.min(bottom, base - delta))
        scroll.stop()
        if (pixels || Theme.simple)
            viewport.contentY = destination
        else
            scroll.start()
    }

    property Connections viewportSignals: Connections {
        target: wheel.viewport
        function onDragStarted() { wheel.stop() }
    }

    property NumberAnimation scroll: NumberAnimation {
        target: wheel.viewport
        property: "contentY"
        to: wheel.destination
        duration: 200
        easing.type: Easing.OutCubic
        onFinished: wheel.viewport.returnToBounds()
    }
}
