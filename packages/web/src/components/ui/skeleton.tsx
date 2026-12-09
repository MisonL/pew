import { Skeleton as BasaltSkeleton } from "@nocoo/basalt/components/skeleton";
import { cn } from "@/lib/utils";

interface SkeletonProps {
  className?: string;
}

/** Block placeholder. Uses Basalt skeleton shimmer; width comes from className. */
export function Skeleton({ className }: SkeletonProps) {
  return (
    <BasaltSkeleton
      variant="line"
      className={cn("max-w-none", className)}
      style={{ width: undefined }}
    />
  );
}
