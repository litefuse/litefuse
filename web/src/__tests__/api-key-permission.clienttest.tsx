import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import {
  ApiKeyPermissionBadge,
  ApiKeyPermissionNotice,
  ApiKeyPermissionSelect,
} from "@/src/features/public-api/components/ApiKeyPermission";

describe("ApiKeyPermissionSelect", () => {
  it("reports the permission the user picks", () => {
    const onChange = jest.fn();
    render(<ApiKeyPermissionSelect value="FULL" onChange={onChange} />);

    fireEvent.click(screen.getByRole("radio", { name: /Ingestion only/ }));

    expect(onChange).toHaveBeenCalledWith("INGESTION");
  });

  it("marks the current permission as selected", () => {
    render(<ApiKeyPermissionSelect value="VIEWER" onChange={jest.fn()} />);

    expect(screen.getByRole("radio", { name: /Read only/ })).toBeChecked();
    expect(
      screen.getByRole("radio", { name: /Full access/ }),
    ).not.toBeChecked();
  });
});

describe("ApiKeyPermissionBadge", () => {
  it.each([
    ["FULL", "Full access"],
    ["INGESTION", "Ingestion only"],
    ["VIEWER", "Read only"],
  ] as const)("labels %s keys as %s", (permission, label) => {
    render(<ApiKeyPermissionBadge permission={permission} />);

    expect(screen.getByText(label)).toBeInTheDocument();
  });
});

describe("ApiKeyPermissionNotice", () => {
  it.each([["FULL"], [undefined]] as const)(
    "shows nothing for a %s key",
    (permission) => {
      const { container } = render(
        <ApiKeyPermissionNotice permission={permission} />,
      );

      expect(container).toBeEmptyDOMElement();
    },
  );

  it("warns that an INGESTION key cannot query data", () => {
    render(<ApiKeyPermissionNotice permission="INGESTION" />);

    expect(screen.getByText(/cannot query/)).toBeInTheDocument();
  });

  it("warns that a VIEWER key cannot write data", () => {
    render(<ApiKeyPermissionNotice permission="VIEWER" />);

    expect(screen.getByText(/can only read data/)).toBeInTheDocument();
  });
});
