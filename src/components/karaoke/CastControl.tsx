import { Button } from "@/components/ui/button";
import { Cast } from "lucide-react";

interface CastControlProps {
  visible: boolean;
  onCast: () => void;
}

/** The single user-facing Cast control. */
export function CastControl({ visible, onCast }: CastControlProps) {
  if (!visible) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={onCast}
      title="Cast to TV"
      aria-label="Cast to TV"
      data-testid="sing-cast-control"
    >
      <Cast className="w-5 h-5" aria-hidden="true" />
    </Button>
  );
}
