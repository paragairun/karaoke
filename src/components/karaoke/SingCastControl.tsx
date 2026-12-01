import { useCallback } from "react";
import { CastControl } from "@/components/karaoke/CastControl";
import { openCastPicker } from "@/lib/nativeCast";

type CastToast = (options: {
  title: string;
  description?: string;
  variant?: "default" | "destructive";
}) => void;

interface SingCastControlProps {
  visible: boolean;
  mediaUrl?: string | null;
  title?: string;
  artist?: string;
  toast: CastToast;
}

/**
 * Sing-screen Cast integration: owns the user feedback and connects the
 * visible control to the native Google Cast chooser.
 */
export function SingCastControl({
  visible,
  mediaUrl,
  title,
  artist,
  toast,
}: SingCastControlProps) {
  const handleCast = useCallback(async () => {
    if (!mediaUrl) {
      toast({
        title: "Backing track is still preparing",
        description: "Wait until the song is ready, then tap Cast again.",
      });
      return;
    }

    toast({
      title: "Opening Cast devices",
      description: "Looking for TVs and Chromecast devices on your Wi-Fi.",
    });

    try {
      await openCastPicker(mediaUrl, title ?? "KaraokeParty", artist ?? "");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error("[cast] Picker launch failed:", error);
      toast({
        title: "Cast could not open",
        description: detail.slice(0, 240),
        variant: "destructive",
      });
    }
  }, [artist, mediaUrl, title, toast]);

  return <CastControl visible={visible} onCast={handleCast} />;
}
