import { type ApiKeyPermission } from "@langfuse/shared";
import { useTranslation } from "react-i18next";
import { i18nKey } from "@/src/features/i18n/i18nKey";
import { Alert, AlertDescription } from "@/src/components/ui/alert";
import { Badge } from "@/src/components/ui/badge";
import { Label } from "@/src/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/src/components/ui/radio-group";

const API_KEY_PERMISSION_OPTIONS: {
  value: ApiKeyPermission;
  label: string;
  description: string;
}[] = [
  {
    value: "FULL",
    label: i18nKey("Full access"),
    description: i18nKey("Read, write and delete all project data."),
  },
  {
    value: "INGESTION",
    label: i18nKey("Ingestion only"),
    description: i18nKey(
      "Send traces, scores and media. Cannot query or delete data. Reusing an ID can update existing data.",
    ),
  },
  {
    value: "VIEWER",
    label: i18nKey("Read only"),
    description: i18nKey("Read project data. Cannot write or delete data."),
  },
];

const labelOf = (permission: ApiKeyPermission) =>
  API_KEY_PERMISSION_OPTIONS.find((option) => option.value === permission)
    ?.label ?? permission;

export function ApiKeyPermissionSelect(props: {
  value: ApiKeyPermission;
  onChange: (permission: ApiKeyPermission) => void;
}) {
  const { t } = useTranslation();

  return (
    <RadioGroup
      value={props.value}
      onValueChange={(value) => props.onChange(value as ApiKeyPermission)}
      className="gap-3"
    >
      {API_KEY_PERMISSION_OPTIONS.map((option) => (
        <div key={option.value} className="flex items-start gap-2">
          <RadioGroupItem
            id={`api-key-permission-${option.value}`}
            value={option.value}
            className="mt-0.5"
          />
          <Label
            htmlFor={`api-key-permission-${option.value}`}
            className="font-normal"
          >
            <span className="font-medium">{t(option.label)}</span>
            <span className="text-muted-foreground block text-xs">
              {t(option.description)}
            </span>
          </Label>
        </div>
      ))}
    </RadioGroup>
  );
}

export function ApiKeyPermissionBadge(props: {
  permission: ApiKeyPermission | undefined;
}) {
  const { t } = useTranslation();
  if (!props.permission) return null;

  return (
    <Badge variant={props.permission === "FULL" ? "outline" : "secondary"}>
      {t(labelOf(props.permission))}
    </Badge>
  );
}

const API_KEY_PERMISSION_NOTICES: Partial<Record<ApiKeyPermission, string>> = {
  INGESTION: i18nKey(
    "This key can only send data. It cannot query traces or other project data.",
  ),
  VIEWER: i18nKey(
    "This key can only read data. It cannot write, change or delete data.",
  ),
};

/** Tells the user what a restricted key cannot do right after creation. */
export function ApiKeyPermissionNotice(props: {
  permission: ApiKeyPermission | undefined;
}) {
  const { t } = useTranslation();
  const notice =
    props.permission && API_KEY_PERMISSION_NOTICES[props.permission];
  if (!notice) return null;

  return (
    <Alert>
      <AlertDescription>{t(notice)}</AlertDescription>
    </Alert>
  );
}
