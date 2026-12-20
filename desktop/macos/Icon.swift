import AppKit

// Render the workbench mark at each Finder and Retina scale.
let directory = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        let context = NSGraphicsContext(bitmapImageRep: bitmap)!.cgContext
        let factor = CGFloat(pixels) / 48
        context.scaleBy(x: factor, y: factor)
        context.translateBy(x: 4, y: 4)
        let cyan = CGColor(red: 0.33, green: 0.86, blue: 0.97, alpha: 1)
        let violet = CGColor(red: 0.67, green: 0.60, blue: 1, alpha: 1)
        context.setFillColor(CGColor(red: 0.04, green: 0.09, blue: 0.19, alpha: 1))
        context.addPath(CGPath(roundedRect: CGRect(x: 0, y: 0, width: 40, height: 40),
                               cornerWidth: 9, cornerHeight: 9, transform: nil))
        context.fillPath()
        context.setLineWidth(2.4)
        context.setLineJoin(.round)
        context.setStrokeColor(cyan)
        context.addLines(between: [CGPoint(x: 30, y: 26), CGPoint(x: 20, y: 32),
            CGPoint(x: 9, y: 26), CGPoint(x: 9, y: 14), CGPoint(x: 20, y: 8), CGPoint(x: 30, y: 14)])
        context.move(to: CGPoint(x: 9, y: 26))
        context.addLine(to: CGPoint(x: 20, y: 20))
        context.addLine(to: CGPoint(x: 30, y: 26))
        context.move(to: CGPoint(x: 20, y: 8))
        context.addLine(to: CGPoint(x: 20, y: 20))
        context.strokePath()
        context.setFillColor(violet)
        context.fillEllipse(in: CGRect(x: 16, y: 16, width: 8, height: 8))
        context.fillEllipse(in: CGRect(x: 27, y: 11, width: 6, height: 6))
        context.setFillColor(cyan)
        context.fillEllipse(in: CGRect(x: 27, y: 23, width: 6, height: 6))
        let file = "icon_\(size)x\(size)" + (scale == 1 ? "" : "@2x") + ".png"
        try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent(file))
    }
}
