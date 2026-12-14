"use client";
import {
  Button,
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
  Listbox,
  ListboxButton,
  ListboxOptions,
  ListboxOption,
} from "@headlessui/react";
import { CaretDown, Check, X, type Icon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

export function Filter({
  label,
  value,
  options,
  onChange,
  icon: Icon,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  icon: Icon;
}) {
  return (
    <Listbox value={value} onChange={onChange}>
      <ListboxButton className="filter" aria-label={label}>
        <Icon />
        <span>{options.find((o) => o.value === value)?.label || "Unavailable"}</span>
        <CaretDown />
      </ListboxButton>
      <ListboxOptions className="choices" anchor="bottom end" transition>
        {options.map((o) => (
          <ListboxOption key={o.value} value={o.value} className="choice">
            <span>{o.label}</span>
            <Check size={16} />
          </ListboxOption>
        ))}
      </ListboxOptions>
    </Listbox>
  );
}

export function Modal({
  children,
  onClose,
  title,
  locked = false,
  drawer = false,
  error,
  toast,
}: {
  children: ReactNode;
  onClose: () => void;
  title: string;
  locked?: boolean;
  drawer?: boolean;
  error?: string;
  toast?: string;
}) {
  return (
    <Dialog
      open
      onClose={() => {
        if (!locked) onClose();
      }}
      className="dialog"
    >
      <DialogBackdrop className="veil" />
      <div className={drawer ? "dialog-frame drawer" : "dialog-frame"}>
        <DialogPanel className="modal">
          <div className="dialog-heading">
            <DialogTitle>{title}</DialogTitle>
            <Button
              className="icon-button"
              disabled={locked}
              aria-label="Close dialog"
              onClick={onClose}
            >
              <X />
            </Button>
          </div>
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          {children}
          {toast && (
            <div role="status" className="toast">
              <Check />
              {toast}
            </div>
          )}
        </DialogPanel>
      </div>
    </Dialog>
  );
}

export function Status({ status }: { status: string }) {
  const tone = ["SUCCESS", "ACTIVE"].includes(status)
    ? "green"
    : ["PENDING", "CREATING"].includes(status)
      ? "yellow"
      : ["FAILED", "REVOKED"].includes(status)
        ? "red"
        : "neutral";
  return (
    <span className={"badge " + tone}>
      <i />
      {status === "SUCCESS" ? "Successful" : status.charAt(0) + status.slice(1).toLowerCase()}
    </span>
  );
}
