import { CheckIcon, CopyIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { Button, type buttonVariants } from "../ui/button";
import type { VariantProps } from "class-variance-authority";
import { TRANSITION_FAST } from "./presets";

export interface CopyButtonProps extends VariantProps<typeof buttonVariants> {
  text: string;
  label?: string;
  copiedLabel?: string;
  onCopied?: () => void;
  className?: string;
}

export function CopyButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  variant = "outline",
  size = "default",
  onCopied,
  className,
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API may be unavailable in non-secure contexts; still show feedback.
    }
    setCopied(true);
    onCopied?.();
  }

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      onClick={() => void handleCopy()}
      className={className}
      aria-live="polite"
    >
      <span className="relative inline-flex size-3.5 items-center justify-center">
        <AnimatePresence mode="wait" initial={false}>
          {copied ? (
            <motion.span
              key="check"
              initial={{ opacity: 0, scale: 0.65, filter: "blur(2px)" }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, scale: 0.65, filter: "blur(2px)" }}
              transition={TRANSITION_FAST}
              className="inline-flex text-positive"
            >
              <CheckIcon className="size-3.5" />
            </motion.span>
          ) : (
            <motion.span
              key="copy"
              initial={{ opacity: 0, scale: 0.65, filter: "blur(2px)" }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, scale: 0.65, filter: "blur(2px)" }}
              transition={TRANSITION_FAST}
              className="inline-flex"
            >
              <CopyIcon className="size-3.5" />
            </motion.span>
          )}
        </AnimatePresence>
      </span>
      <span>{copied ? copiedLabel : label}</span>
    </Button>
  );
}
