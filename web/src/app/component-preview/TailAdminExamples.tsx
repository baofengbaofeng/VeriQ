import { useState } from "react";
import { useAppLocale } from "../../i18n/locale";
import { useSampleState } from "./preview-state";
import {
    Accordion,
    AccordionItem,
    AccordionTrigger,
    AccordionContent,
} from "../../../vendor/catalog/tailadmin/accordion";
import { Alert, AlertTitle, AlertDescription } from "../../../vendor/catalog/tailadmin/alert";
import { InputGroup, InputGroupAddon } from "../../../vendor/catalog/tailadmin/input-group";
import { ButtonGroup } from "../../../vendor/catalog/tailadmin/button-group";
import { Card, CardContent, CardTitle, CardHeader, CardDescription } from "../../../vendor/catalog/tailadmin/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../../vendor/catalog/tailadmin/collapsible";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "../../../vendor/catalog/tailadmin/input-otp";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../../../vendor/catalog/tailadmin/popover";
import { Progress } from "../../../vendor/catalog/tailadmin/progress-bar";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "../../../vendor/catalog/tailadmin/resizable";
import { ScrollArea } from "../../../vendor/catalog/tailadmin/scroll-area";
import { Separator } from "../../../vendor/catalog/tailadmin/separator";
import { Skeleton } from "../../../vendor/catalog/tailadmin/skeleton";
import { Slider } from "../../../vendor/catalog/tailadmin/slider";
import { Toggle } from "../../../vendor/catalog/tailadmin/toggle";
import { ToggleGroup, ToggleGroupItem } from "../../../vendor/catalog/tailadmin/toggle-group";
import clip from "../../../vendor/catalog/assets/c-major-arpeggio.mp4";

export default function TailAdminExample({ kind }: { kind: string }) {
    const zh = useAppLocale().language === "zh";
    const { state } = useSampleState();
    const disabled = state === "disabled";
    const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
    const [choice, setChoice] = useState(0);
    const [value, setValue] = useState(45);
    const choices = zh ? ["概览", "详情", "记录"] : ["Overview", "Details", "History"];
    const detail = zh ? "12 条测试用例，11 条已通过。" : "11 of 12 test cases passed.";
    const heading = zh ? "测试报告" : "Test report";
    const trigger = "rounded-lg border border-gray-300 px-3 py-2 text-sm hover:bg-muted disabled:opacity-50";
    const title = zh ? "查看结果" : "View results";
    const loading = (
        <div role="status" aria-label={zh ? "加载中" : "Loading"} className="grid gap-3">
            <Skeleton className="h-4 w-3/5" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-4/5" />
        </div>
    );
    switch (kind) {
        case "accordion":
            return (
                <Accordion disabled={disabled} defaultValue={["Overview"]}>
                    {choices.map((label, i) => (
                        <AccordionItem key={label} value={["Overview", "Details", "History"][i]}>
                            <AccordionTrigger>{label}</AccordionTrigger>
                            <AccordionContent>{[heading, detail, "DEMO-08"][i]}</AccordionContent>
                        </AccordionItem>
                    ))}
                </Accordion>
            );
        case "collapsible":
            return (
                <Collapsible disabled={disabled}>
                    <CollapsibleTrigger className={trigger}>{title}</CollapsibleTrigger>
                    <CollapsibleContent className="pt-3">{detail}</CollapsibleContent>
                </Collapsible>
            );
        case "button-group":
            return (
                <ButtonGroup>
                    {choices.map((label, i) => (
                        <button
                            type="button"
                            disabled={disabled}
                            key={label}
                            onClick={() => setChoice(i)}
                            aria-pressed={choice === i}
                            className={trigger + " aria-pressed:bg-brand-500 aria-pressed:text-white"}
                        >
                            {label}
                        </button>
                    ))}
                </ButtonGroup>
            );
        case "toggle":
            return (
                <Toggle variant="outline" disabled={disabled}>
                    {zh ? "加粗" : "Bold"}
                </Toggle>
            );
        case "toggle-group":
            return (
                <ToggleGroup variant="outline" disabled={disabled} defaultValue={["0"]}>
                    {choices.map((label, i) => (
                        <ToggleGroupItem key={label} value={String(i)}>
                            {label}
                        </ToggleGroupItem>
                    ))}
                </ToggleGroup>
            );
        case "slider":
            return (
                <div className="grid gap-3">
                    <output>{value}%</output>
                    <Slider
                        disabled={disabled}
                        aria-label={zh ? "比例" : "Percentage"}
                        value={value}
                        onValueChange={(v) => setValue(typeof v === "number" ? v : v[0])}
                    />
                </div>
            );
        case "input-otp":
            return (
                <InputOTP
                    maxLength={6}
                    disabled={disabled}
                    aria-label={zh ? "验证码" : "Verification code"}
                    aria-invalid={state === "invalid"}
                >
                    <InputOTPGroup>
                        {[0, 1, 2, 3, 4, 5].map((index) => (
                            <InputOTPSlot key={index} index={index} />
                        ))}
                    </InputOTPGroup>
                </InputOTP>
            );
        case "popover":
            return (
                <div ref={setAnchor}>
                    <Popover>
                        <PopoverTrigger disabled={disabled} className={trigger}>
                            {title}
                        </PopoverTrigger>
                        <PopoverContent container={anchor ?? undefined} className="p-4">
                            <PopoverTitle>{heading}</PopoverTitle>
                            {detail}
                        </PopoverContent>
                    </Popover>
                </div>
            );
        case "resizable":
            return (
                <div className="h-28">
                    <ResizablePanelGroup orientation="horizontal">
                        <ResizablePanel minSize="20%" className="bg-muted p-3">
                            {choices[0]}
                        </ResizablePanel>
                        <ResizableHandle withHandle />
                        <ResizablePanel minSize="20%" className="bg-muted p-3">
                            {detail}
                        </ResizablePanel>
                    </ResizablePanelGroup>
                </div>
            );
        case "separator":
            return (
                <div className="grid gap-3">
                    {heading}
                    <Separator />
                    {detail}
                </div>
            );
        case "scroll-area":
            return (
                <ScrollArea className="h-32">
                    {Array.from({ length: 12 }, (_, i) => i + 1).map((row) => (
                        <div className="border-b border-border p-2" key={row}>
                            {heading} {row}
                        </div>
                    ))}
                </ScrollArea>
            );
        case "progress-bar":
            return (
                <div className="flex items-center gap-3">
                    <Progress className="flex-1" aria-label={heading} value={value} />
                    <button
                        type="button"
                        className={trigger}
                        onClick={() => setValue(value === 100 ? 0 : Math.min(100, value + 10))}
                    >
                        {value}%
                    </button>
                </div>
            );
        case "skeleton":
            return loading;
        case "card":
            return (
                <Card>
                    <CardHeader>
                        <CardTitle>{heading}</CardTitle>
                        <CardDescription>DEMO-08</CardDescription>
                    </CardHeader>
                    <CardContent>
                        {state === "loading" ? (
                            loading
                        ) : state === "empty" ? (
                            zh ? (
                                "暂无数据"
                            ) : (
                                "No data"
                            )
                        ) : state === "error" ? (
                            <Alert variant="destructive">{zh ? "读取失败" : "Read failed"}</Alert>
                        ) : (
                            detail
                        )}
                    </CardContent>
                </Card>
            );
        case "video":
            return (
                <video
                    controls
                    preload="metadata"
                    className="aspect-video w-full bg-black"
                    aria-label={zh ? "琶音示例" : "Arpeggio"}
                    src={clip}
                >
                    <track kind="captions" label={zh ? "无对白" : "Instrumental"} />
                </video>
            );
        case "input-group":
            return (
                <InputGroup>
                    <InputGroupAddon>https://</InputGroupAddon>
                    <input
                        data-slot="input-group-control"
                        className="w-full min-w-0 border-l border-border p-2"
                        aria-label={zh ? "域名" : "Domain"}
                        placeholder="example.com"
                        disabled={disabled}
                    />
                </InputGroup>
            );
        default: {
            const variant =
                kind === "success" || kind === "warning" || kind === "destructive" || kind === "info"
                    ? kind
                    : "default";
            const titles = {
                default: heading,
                success: zh ? "已保存" : "Saved",
                warning: zh ? "请检查" : "Review required",
                info: zh ? "提示" : "Information",
                destructive: zh ? "读取失败" : "Read failed",
            };
            return (
                <Alert variant={variant}>
                    <AlertTitle>{titles[variant]}</AlertTitle>
                    <AlertDescription>
                        {variant === "destructive" ? (zh ? "请稍后重试。" : "Please retry later.") : detail}
                    </AlertDescription>
                </Alert>
            );
        }
    }
}
