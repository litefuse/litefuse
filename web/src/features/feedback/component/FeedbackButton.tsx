import { Button } from "@/src/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogDescription,
  DialogPortal,
  DialogBody,
} from "@/src/components/ui/dialog";
import { useState } from "react";
import Link from "next/link";
import { Bug, Sparkles } from "lucide-react";

import { useTranslation } from "react-i18next";
interface FeedbackDialogProps {
  className?: string;
  children: React.ReactNode;
  title?: string;
  description?: string;
}

export function FeedbackButtonWrapper({
  className,
  children,
  description = "What do you think about DeepTrack? What can be improved? Please share it with the community on GitHub to shape the future of DeepTrack.",
  title = "Provide Feedback",
}: FeedbackDialogProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        className={className}
        asChild
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </DialogTrigger>
      <DialogPortal>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="flex flex-row flex-wrap items-center justify-center gap-3 sm:justify-start">
              <Link
                href="https://github.com/litefuse/litefuse/issues"
                target="_blank"
              >
                <Button variant="secondary">
                  <Sparkles className="mr-2 h-4 w-4" />{" "}
                  {t("Submit Feature Request")}
                </Button>
              </Link>
              <Link
                href="https://github.com/litefuse/litefuse/issues"
                target="_blank"
              >
                <Button variant="secondary">
                  <Bug className="mr-2 h-4 w-4" /> {t("Report a Bug")}
                </Button>
              </Link>
            </div>
          </DialogBody>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
