// @vitest-environment jsdom
// Render contract for the full shadcn/Radix wrapper catalogue. Existing
// interaction tests cover the controls used by the app; this matrix ensures
// every reusable primitive remains importable and can render in isolation.
import React from "react";
import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import * as Accordion from "@/components/ui/accordion";
import * as AlertDialog from "@/components/ui/alert-dialog";
import * as Alert from "@/components/ui/alert";
import * as AspectRatio from "@/components/ui/aspect-ratio";
import * as Avatar from "@/components/ui/avatar";
import * as Badge from "@/components/ui/badge";
import * as Breadcrumb from "@/components/ui/breadcrumb";
import * as Button from "@/components/ui/button";
import * as Calendar from "@/components/ui/calendar";
import * as Card from "@/components/ui/card";
import * as Carousel from "@/components/ui/carousel";
import * as Chart from "@/components/ui/chart";
import * as Checkbox from "@/components/ui/checkbox";
import * as Collapsible from "@/components/ui/collapsible";
import * as Command from "@/components/ui/command";
import * as ContextMenu from "@/components/ui/context-menu";
import * as Dialog from "@/components/ui/dialog";
import * as Drawer from "@/components/ui/drawer";
import * as DropdownMenu from "@/components/ui/dropdown-menu";
import * as HoverCard from "@/components/ui/hover-card";
import * as InputOTP from "@/components/ui/input-otp";
import * as Input from "@/components/ui/input";
import * as Label from "@/components/ui/label";
import * as Menubar from "@/components/ui/menubar";
import * as NavigationMenu from "@/components/ui/navigation-menu";
import * as Pagination from "@/components/ui/pagination";
import * as Popover from "@/components/ui/popover";
import * as Progress from "@/components/ui/progress";
import * as RadioGroup from "@/components/ui/radio-group";
import * as Resizable from "@/components/ui/resizable";
import * as ScrollArea from "@/components/ui/scroll-area";
import * as Select from "@/components/ui/select";
import * as Separator from "@/components/ui/separator";
import * as Sheet from "@/components/ui/sheet";
import * as Sidebar from "@/components/ui/sidebar";
import * as Skeleton from "@/components/ui/skeleton";
import * as Slider from "@/components/ui/slider";
import * as Switch from "@/components/ui/switch";
import * as Sonner from "@/components/ui/sonner";
import * as Table from "@/components/ui/table";
import * as Tabs from "@/components/ui/tabs";
import * as Textarea from "@/components/ui/textarea";
import * as Toast from "@/components/ui/toast";
import * as Toaster from "@/components/ui/toaster";
import * as ToggleGroup from "@/components/ui/toggle-group";
import * as Toggle from "@/components/ui/toggle";
import * as Tooltip from "@/components/ui/tooltip";

const testedUiFiles = [
  "accordion.tsx", "alert-dialog.tsx", "alert.tsx", "aspect-ratio.tsx", "avatar.tsx",
  "badge.tsx", "breadcrumb.tsx", "button.tsx", "calendar.tsx", "card.tsx", "carousel.tsx",
  "chart.tsx", "checkbox.tsx", "collapsible.tsx", "command.tsx", "context-menu.tsx",
  "dialog.tsx", "drawer.tsx", "dropdown-menu.tsx", "hover-card.tsx", "input-otp.tsx",
  "input.tsx", "label.tsx", "menubar.tsx", "navigation-menu.tsx", "pagination.tsx",
  "popover.tsx", "progress.tsx", "radio-group.tsx", "resizable.tsx", "scroll-area.tsx",
  "select.tsx", "separator.tsx", "sheet.tsx", "sidebar.tsx", "skeleton.tsx", "slider.tsx",
  "sonner.tsx", "switch.tsx", "table.tsx", "tabs.tsx", "textarea.tsx", "toast.tsx",
  "toaster.tsx", "toggle-group.tsx", "toggle.tsx", "tooltip.tsx",
];
\nconst cases: Array<[string, React.ElementType, Record<string, unknown>]> = [
  ["Accordion", Accordion.Accordion, { type: "single", collapsible: true, defaultValue: "item" }],
  ["AlertDialog", AlertDialog.AlertDialog, {}],
  ["Alert", Alert.Alert, {}],
  ["AspectRatio", AspectRatio.AspectRatio, { ratio: 16 / 9 }],
  ["Avatar", Avatar.Avatar, {}],
  ["Badge", Badge.Badge, {}],
  ["Breadcrumb", Breadcrumb.Breadcrumb, {}],
  ["Button", Button.Button, { type: "button" }],
  ["Calendar", Calendar.Calendar, { mode: "single" }],
  ["Card", Card.Card, {}],
  ["Carousel", Carousel.Carousel, { opts: { loop: false } }],
  ["ChartContainer", Chart.ChartContainer, { config: {} }],
  ["Checkbox", Checkbox.Checkbox, { checked: false }],
  ["Collapsible", Collapsible.Collapsible, { open: true }],
  ["Command", Command.Command, {}],
  ["ContextMenu", ContextMenu.ContextMenu, {}],
  ["Dialog", Dialog.Dialog, {}],
  ["Drawer", Drawer.Drawer, {}],
  ["DropdownMenu", DropdownMenu.DropdownMenu, {}],
  ["HoverCard", HoverCard.HoverCard, {}],
  ["InputOTP", InputOTP.InputOTP, { maxLength: 4 }],
  ["Input", Input.Input, { placeholder: "Test input" }],
  ["Label", Label.Label, { htmlFor: "test-input" }],
  ["Menubar", Menubar.Menubar, {}],
  ["NavigationMenu", NavigationMenu.NavigationMenu, {}],
  ["Pagination", Pagination.Pagination, {}],
  ["Popover", Popover.Popover, {}],
  ["Progress", Progress.Progress, { value: 25 }],
  ["RadioGroup", RadioGroup.RadioGroup, { value: "one" }],
  ["ResizablePanelGroup", Resizable.ResizablePanelGroup, { direction: "horizontal" }],
  ["ScrollArea", ScrollArea.ScrollArea, {}],
  ["Select", Select.Select, { defaultValue: "one" }],
  ["Separator", Separator.Separator, { orientation: "horizontal" }],
  ["Sheet", Sheet.Sheet, {}],
  ["SidebarProvider", Sidebar.SidebarProvider, {}],
  ["Skeleton", Skeleton.Skeleton, {}],
  ["Slider", Slider.Slider, { defaultValue: [25], max: 100 }],
  ["Switch", Switch.Switch, { checked: false }],
  ["Sonner Toaster", Sonner.Toaster, {}],
  ["Table", Table.Table, {}],
  ["Tabs", Tabs.Tabs, { defaultValue: "one" }],
  ["Textarea", Textarea.Textarea, { placeholder: "Test textarea" }],
  ["Toast", Toast.Toast, { open: true }],
  ["Toaster", Toaster.Toaster, {}],
  ["ToggleGroup", ToggleGroup.ToggleGroup, { type: "single" }],
  ["Toggle", Toggle.Toggle, {}],
  ["TooltipProvider", Tooltip.TooltipProvider, {}],
];

describe("UI primitive render catalogue", () => {\n  it("has a render test for every UI primitive module", () => {\n    const discovered = Object.keys(import.meta.glob("../*.tsx")).map((path) => path.split("/").pop()!).sort();\n    expect(discovered).toEqual([...testedUiFiles].sort());\n    expect(cases).toHaveLength(testedUiFiles.length);\n  });
  it.each(cases)("%s renders without throwing", (name, Component, props) => {
    const html = renderToString(
      <Sidebar.SidebarProvider>
        <Tooltip.TooltipProvider>
          <Toast.ToastProvider>{React.createElement(Component, props, name === "Input" ? undefined : <span>primitive child</span>)}<Toast.ToastViewport /></Toast.ToastProvider>
        </Tooltip.TooltipProvider>
      </Sidebar.SidebarProvider>,
    );
    expect(html.length, name).toBeGreaterThan(0);
  });
});
