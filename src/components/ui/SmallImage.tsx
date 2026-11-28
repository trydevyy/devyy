import { useEffect, useRef, useState } from "react";
import { nativeLinux } from "../../lib/native";

export default function SmallImage({
  src,
  size,
  className,
  fit = "contain",
  onError,
}: {
  src: string;
  size: number;
  className?: string;
  fit?: "contain" | "cover";
  onError?: () => void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [rendered, setRendered] = useState("");

  useEffect(() => {
    const img = image.current;
    const output = canvas.current;
    const context = output?.getContext("2d");
    if (!img || !output || !context) return;
    let drawnSize = 0;

    function draw() {
      if (!img?.complete || !img.naturalWidth || !output || !context) return;
      // Keep edge detail for the final subpixel resize at fractional UI zoom.
      const pixels = Math.ceil(size * Math.max(2, window.devicePixelRatio));
      if (drawnSize === pixels) return;

      const { naturalWidth, naturalHeight } = img;
      const side =
        fit === "cover" ? Math.min(naturalWidth, naturalHeight) : null;
      const width = side ?? naturalWidth;
      const height = side ?? naturalHeight;
      const ratio = pixels / Math.max(width, height);
      const targetWidth = width * ratio;
      const targetHeight = height * ratio;
      let source: CanvasImageSource = img;
      let x = (naturalWidth - width) / 2;
      let y = (naturalHeight - height) / 2;
      let w = width;
      let h = height;
      // Limit large downscales without accumulating softness at icon size.
      while (Math.max(w, h) > pixels * 3) {
        const step = document.createElement("canvas");
        step.width = Math.ceil(w / 2);
        step.height = Math.ceil(h / 2);
        const sampler = step.getContext("2d");
        if (!sampler) break;
        sampler.drawImage(source, x, y, w, h, 0, 0, step.width, step.height);
        source = step;
        x = y = 0;
        w = step.width;
        h = step.height;
      }
      output.width = output.height = pixels;
      context.drawImage(
        source,
        x,
        y,
        w,
        h,
        (pixels - targetWidth) / 2,
        (pixels - targetHeight) / 2,
        targetWidth,
        targetHeight,
      );
      drawnSize = pixels;
      setRendered(src);
    }

    img.addEventListener("load", draw);
    window.addEventListener("resize", draw);
    draw();
    return () => {
      img.removeEventListener("load", draw);
      window.removeEventListener("resize", draw);
    };
  }, [fit, size, src]);

  const ready = nativeLinux && rendered === src;
  const original = (
    <img
      ref={image}
      src={src}
      alt=""
      width={size}
      height={size}
      className={nativeLinux ? undefined : className}
      style={{ objectFit: fit }}
      draggable={false}
      onError={onError}
      hidden={ready}
    />
  );
  if (!nativeLinux) return original;
  return (
    <span
      className={`small-image ${className ?? ""}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {original}
      <canvas ref={canvas} hidden={!ready} />
    </span>
  );
}
