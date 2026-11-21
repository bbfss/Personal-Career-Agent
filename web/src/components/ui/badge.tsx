import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import * as Slot from "radix-ui/slot";

const badgeVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-md border border-transparent px-2 py-0.5 text-[12px] font-medium leading-4 whitespace-nowrap transition-colors [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground",
        soft: "bg-primary-soft text-primary-text",
        secondary: "bg-secondary text-muted-foreground",
        outline: "border-border bg-background text-muted-foreground",
        destructive: "bg-destructive-soft text-destructive-text",
        success: "bg-success-soft text-success-text",
        warning: "bg-warning-soft text-warning-text",
      },
    },
    defaultVariants: {
      variant: "secondary",
    },
  },
);

function Badge({
  className,
  variant = "secondary",
  asChild = false,
  ...props
}: React.ComponentPropsWithoutRef<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "span";
  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}

export { Badge, badgeVariants };
