import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";
import { type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "../../lib/utils";
import { toggleVariants } from "./toggle";

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    orientation?: "horizontal" | "vertical";
  }
>({
  size: "default",
  variant: "default",
  spacing: 0,
  orientation: "horizontal",
});

function ToggleGroup({
  className,
  variant = "default",
  size = "default",
  spacing = 0,
  orientation = "horizontal",
  children,
  ...props
}: ToggleGroupPrimitive.Props &
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    orientation?: "horizontal" | "vertical";
  }) {
  const segmented = spacing === 0;

  return (
    <ToggleGroupPrimitive
      data-slot="toggle-group"
      data-variant={variant}
      data-size={size}
      data-spacing={spacing}
      data-orientation={orientation}
      className={cn(
        "group/toggle-group inline-flex w-fit items-center",
        orientation === "vertical" ? "flex-col items-stretch" : "flex-row",
        segmented
          ? "gap-0.5 rounded-lg border border-border/80 bg-muted/75 p-0.5 shadow-[inset_0_1px_1px_rgba(0,0,0,0.04)] dark:bg-muted/60 dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.3)]"
          : "gap-1.5",
        className,
      )}
      {...props}
    >
      <ToggleGroupContext.Provider value={{ variant, size, spacing, orientation }}>
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  );
}

function ToggleGroupItem({
  className,
  children,
  variant = "default",
  size = "default",
  ...props
}: TogglePrimitive.Props & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext);
  const segmented = (context.spacing ?? 0) === 0;
  const resolvedSize = context.size ?? size;
  const resolvedVariant = segmented ? "default" : (context.variant ?? variant);

  return (
    <TogglePrimitive
      data-slot="toggle-group-item"
      data-variant={resolvedVariant}
      data-size={resolvedSize}
      className={cn(
        toggleVariants({
          variant: resolvedVariant,
          size: resolvedSize,
        }),
        segmented &&
          "rounded-md border-0 shadow-none hover:bg-transparent aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-[var(--shadow-btn-secondary)] aria-pressed:ring-1 aria-pressed:ring-border/75",
        className,
      )}
      {...props}
    >
      {children}
    </TogglePrimitive>
  );
}

export { ToggleGroup, ToggleGroupItem };
