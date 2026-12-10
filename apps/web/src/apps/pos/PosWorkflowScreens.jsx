import {
  ArrowLeft,
  Banknote,
  CheckCircle2,
  Clock,
  CreditCard,
  Delete,
  History,
  LockKeyhole,
  MonitorCog,
  Minus,
  PauseCircle,
  Play,
  Plus,
  ReceiptText,
  RefreshCw,
  Repeat2,
  Search,
  Settings2,
  ShoppingBag,
  SlidersHorizontal,
  Store,
  Trash2,
  UnlockKeyhole,
  UserRound,
  Wifi,
  WifiOff,
  X
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { applyPosPinKey, isPosPinSubmittable, POS_PIN_MAX_LENGTH, POS_PIN_MIN_LENGTH } from "./pinKeypad.js";
import {
  applyCashKey,
  cashTenderCentsToInput,
  cashTenderInputToCents,
  cashTenderSummary,
  normalizeCashTenderInput,
  quickCashTenderAmounts
} from "./cashTender.js";
import { canModifyPosItem, shouldOpenCustomization } from "./customization.js";
import OpenCheckPanel from "./OpenCheckPanel.jsx";
import { canAddToCheck, canPayCheck, checkStatusLine } from "./openChecks.js";
import ManagerApproval from "./ManagerApproval.jsx";
import { approvalOperation, hasPendingRefund, isVoidableUnpaid, operationLabel, reasonCodeFor, refundDoneMessage, refundableCents, saleTender } from "./voidRefund.js";
import { isNativeApp } from "../../shared/nativeApp.js";

function money(cents = 0) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number(cents || 0) / 100);
}

export function PosScreenHeader({ eyebrow, title, detail, onBack, actions }) {
  return (
    <header className="pos-workflow-header">
      <div>
        {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
        <h2>{title}</h2>
        {detail ? <p>{detail}</p> : null}
      </div>
      <div className="pos-workflow-header-actions">
        {onBack ? <button className="button-muted" type="button" onClick={onBack}><ArrowLeft size={18} />Back</button> : null}
        {actions}
      </div>
    </header>
  );
}

export function PosBootScreen({ restaurantName = "Restaurant", stage = "Connecting to register..." }) {
  return (
    <section className="pos-boot-screen" aria-live="polite" aria-busy="true">
      <div className="pos-boot-mark"><Store size={30} /></div>
      <h2>{stage}</h2>
      <p>Preparing {restaurantName} POS. This should only take a moment.</p>
      <div className="pos-boot-lines" aria-hidden="true"><span /><span /><span /></div>
    </section>
  );
}

export function PosOfflineScreen({ hasDraft, title = "Register is offline", message = "", developmentHint = "", onRetry }) {
  return (
    <section className="pos-centered-screen" role="status">
      <WifiOff size={40} />
      <h2>{title}</h2>
      <p>{message || (hasDraft ? "Your active order is preserved on this device. Reconnect before quoting, payment, or Kitchen submission." : "Reconnect to the Loohar API before starting an order.")}</p>
      {developmentHint ? <small className="pos-recovery-development-hint">{developmentHint}</small> : null}
      <button className="button-primary" type="button" onClick={onRetry}><RefreshCw size={18} />Try again</button>
    </section>
  );
}

export function RegisterLockScreen({ restaurant, device, shift, online, now, onBegin }) {
  const formattedTime = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(now);
  const formattedDate = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" }).format(now);
  return (
    <button className="pos-lock-screen" type="button" onClick={onBegin} aria-label="Tap to unlock register">
      <div className="pos-lock-brand"><Store size={36} /><span>{restaurant?.name || "Restaurant"}</span></div>
      <div className="pos-lock-clock"><strong>{formattedTime}</strong><span>{formattedDate}</span></div>
      <div className="pos-lock-details">
        <span>{device?.name || "Register"}</span>
        <span>{device?.location?.name || restaurant?.locations?.[0]?.name || "Primary location"}</span>
        <span className={online ? "good" : "warn"}>{online ? <Wifi size={17} /> : <WifiOff size={17} />}{online ? "Online" : "Offline"}</span>
        <span>{shift?.status === "OPEN" ? "Shift open" : "Shift closed"}</span>
      </div>
      <span className="pos-touch-unlock"><UnlockKeyhole size={22} />Tap to unlock</span>
    </button>
  );
}

const pinKeys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "backspace", "0", "clear"];

export function CashierPinScreen({ pin, setPin, error, lockedUntil, saving, onSubmit, onCancel, minLength = POS_PIN_MIN_LENGTH, maxLength = POS_PIN_MAX_LENGTH }) {
  const disabled = saving || !isPosPinSubmittable(pin, minLength, maxLength) || Boolean(lockedUntil);
  const applyKey = (key) => {
    if (saving || lockedUntil) return;
    setPin((current) => applyPosPinKey(current, key, maxLength));
  };
  const handleKeyDown = (event) => {
    if (/^\d$/.test(event.key)) {
      event.preventDefault();
      applyKey(event.key);
    } else if (event.key === "Backspace") {
      event.preventDefault();
      applyKey("backspace");
    } else if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };
  return (
    <section className="pos-pin-screen">
      <div className="pos-pin-layout">
        <div className="pos-pin-intro">
          <span className="pos-pin-icon"><LockKeyhole size={32} /></span>
          <div><h2>Cashier sign in</h2><p>Enter your personal POS PIN</p></div>
          <small>{minLength}–{maxLength} digits. Five failed attempts temporarily lock this account.</small>
          {error ? <div className="pos-alert" role="alert">{error}</div> : null}
          {lockedUntil ? <div className="pos-alert" role="alert">PIN entry is locked until {new Date(lockedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.</div> : null}
        </div>
        <form className="pos-pin-form" onSubmit={onSubmit} onKeyDown={handleKeyDown}>
          <div className="pos-pin-dots" role="status" aria-label={`${pin.length} of ${minLength} to ${maxLength} PIN digits entered`}>
            {Array.from({ length: pin.length }, (_, index) => <span className="filled" key={index} aria-hidden="true" />)}
          </div>
          <div className="pos-pin-keypad" aria-label="POS PIN keypad">
            {pinKeys.map((key, index) => {
              const isBackspace = key === "backspace";
              const isClear = key === "clear";
              return (
                <button className={isBackspace || isClear ? "utility" : "digit"} type="button" onClick={() => applyKey(key)} disabled={saving || Boolean(lockedUntil) || ((isBackspace || isClear) && !pin.length)} aria-label={isBackspace ? "Delete last PIN digit" : isClear ? "Clear PIN" : `PIN digit ${key}`} autoFocus={index === 0} key={key}>
                  {isBackspace ? <Delete size={22} /> : isClear ? "Clear" : key}
                </button>
              );
            })}
          </div>
          <button className="button-primary pos-pin-unlock" type="submit" disabled={disabled}><UnlockKeyhole size={18} />{saving ? "Checking..." : "Unlock register"}</button>
          <button className="button-muted pos-pin-cancel" type="button" onClick={onCancel} disabled={saving}>Cancel</button>
        </form>
      </div>
    </section>
  );
}

export function RegisterHomeScreen({ restaurant, device, shift, heldCount, openCount, recentCount, onNewOrder, onHeld, onOpen, onRecent, onReprint, onShift, onSettings, onManager, onDayClose = null, onLock, offline = false, pendingSyncCount = 0, syncing = false, reviewCount = 0, onOfflineReview = null, taxSetupMissing = false }) {
  const shiftOpen = shift?.status === "OPEN";
  const actions = [
    { label: "New order", detail: "Start dine-in, takeout, delivery, or walk-in service.", icon: ShoppingBag, action: onNewOrder, primary: true },
    { label: "Held orders", detail: `${heldCount || 0} waiting`, icon: PauseCircle, action: onHeld, disabled: offline },
    { label: "Open orders", detail: `${openCount || 0} in progress`, icon: ReceiptText, action: onOpen, disabled: offline },
    { label: "Recent orders", detail: `${recentCount || 0} today`, icon: History, action: onRecent, disabled: offline },
    { label: "Reprint receipt", detail: "Find a completed order", icon: ReceiptText, action: onReprint, disabled: offline },
    { label: "Shift", detail: shift?.status === "OPEN" ? "Open" : "Closed", icon: Clock, action: onShift, disabled: offline },
    ...(onOfflineReview && reviewCount > 0
      ? [{ label: "Offline sales to review", detail: `${reviewCount} need${reviewCount === 1 ? "s" : ""} a manager`, icon: WifiOff, action: onOfflineReview }]
      : []),
    ...(onDayClose ? [{ label: "End of day", detail: "Review and close a business day", icon: Clock, action: onDayClose, disabled: offline }] : []),
    { label: "Register settings", detail: device?.name || "Configure register", icon: MonitorCog, action: onSettings, disabled: offline },
    { label: "Manager actions", detail: "Protected controls", icon: LockKeyhole, action: onManager, disabled: offline }
  ];
  return (
    <section className="pos-home-screen">
      <PosScreenHeader eyebrow={restaurant?.name || "Restaurant"} title="Register home" detail="Choose a task to continue." actions={<button className="button-muted" type="button" onClick={onLock}><LockKeyhole size={18} />Lock</button>} />
      {offline || pendingSyncCount > 0 ? <div className={`pos-home-operational-status ${offline ? "offline" : "syncing"}`} role="status"><strong>{offline ? "Offline" : syncing ? "Syncing" : "Pending Sync"}</strong><span>Pending Sync: {pendingSyncCount}</span>{reviewCount > 0 ? <span>Needs review: {reviewCount}</span> : null}</div> : null}
      {taxSetupMissing ? <div className="pos-alert" role="alert"><strong>No sales can be taken yet.</strong> Tax is not set up for this location, so the register cannot total an order, including a cash order.</div> : null}
      {!shiftOpen && !offline ? <div className="pos-menu-state stale" role="status">No shift is open. Choose Shift and open one before taking cash.</div> : null}
      <div className="pos-home-grid">
        {actions.map(({ label, detail, icon: Icon, action, primary, disabled }) => (
          <button className={`pos-home-action${primary ? " primary" : ""}`} type="button" onClick={action} disabled={disabled} key={label}>
            <Icon size={26} />
            <strong>{label}</strong>
            <span>{detail}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

const orderTypes = [
  ["WALK_IN", "Walk-in"],
  ["DINE_IN", "Dine-in"],
  ["PICKUP", "Pickup"],
  ["DELIVERY", "Delivery"],
  ["DRIVE_THRU", "Drive-thru"],
  ["CURBSIDE", "Curbside"],
  ["CATERING", "Catering"]
];

const ORDER_SETUP_FIELDS = {
  WALK_IN: [
    { key: "name", label: "Guest identifier", placeholder: "Walk-in guest", mode: "OPTIONAL" },
    { key: "phone", label: "Phone", inputMode: "tel", mode: "OPTIONAL" }
  ],
  DINE_IN: [
    { key: "tableNumber", label: "Table", placeholder: "Table 12", mode: "REQUIRED", root: true },
    { key: "seat", label: "Seat", placeholder: "Seat 2", mode: "OPTIONAL" },
    { key: "server", label: "Server", mode: "REQUIRED" },
    { key: "guestCount", label: "Guest count", type: "number", inputMode: "numeric", min: "1", mode: "REQUIRED" },
    { key: "name", label: "Guest name", mode: "OPTIONAL" }
  ],
  PICKUP: [
    { key: "name", label: "Pickup name", mode: "REQUIRED" },
    { key: "phone", label: "Phone", inputMode: "tel", mode: "REQUIRED" },
    { key: "pickupTime", label: "Pickup time", type: "datetime-local", mode: "REQUIRED" }
  ],
  DELIVERY: [
    { key: "name", label: "Customer name", mode: "REQUIRED" },
    { key: "phone", label: "Phone", inputMode: "tel", mode: "REQUIRED" },
    { key: "deliveryAddress", label: "Delivery address", mode: "REQUIRED", wide: true },
    { key: "deliveryInstructions", label: "Delivery instructions", mode: "OPTIONAL", wide: true }
  ],
  DRIVE_THRU: [
    { key: "vehicle", label: "Vehicle identifier", placeholder: "Blue SUV", mode: "REQUIRED" },
    { key: "name", label: "Order name", mode: "REQUIRED" },
    { key: "phone", label: "Phone", inputMode: "tel", mode: "OPTIONAL" }
  ],
  CURBSIDE: [
    { key: "name", label: "Pickup name", mode: "REQUIRED" },
    { key: "phone", label: "Phone", inputMode: "tel", mode: "REQUIRED" },
    { key: "vehicle", label: "Vehicle", placeholder: "Blue SUV", mode: "REQUIRED" },
    { key: "parkingSpot", label: "Parking spot", placeholder: "Spot 4", mode: "REQUIRED" }
  ],
  CATERING: [
    { key: "eventName", label: "Event name", mode: "REQUIRED" },
    { key: "name", label: "Contact name", mode: "REQUIRED" },
    { key: "phone", label: "Phone", inputMode: "tel", mode: "REQUIRED" },
    { key: "eventDateTime", label: "Event date and time", type: "datetime-local", mode: "REQUIRED" },
    { key: "headcount", label: "Headcount", type: "number", inputMode: "numeric", min: "1", mode: "REQUIRED" }
  ]
};

function setupFieldMode(policy, orderType, field) {
  const configured = String(policy?.[orderType]?.[field.key] || field.mode || "OPTIONAL").toUpperCase();
  return ["REQUIRED", "OPTIONAL", "HIDDEN"].includes(configured) ? configured : field.mode;
}

export function NewOrderSetupScreen({
  orderType,
  setOrderType,
  customer,
  setCustomer,
  tableNumber,
  setTableNumber,
  notes,
  setNotes,
  locations,
  locationId,
  setLocationId,
  deliveryZones = [],
  orderFieldPolicy = {},
  onStart,
  onBack
}) {
  const updateCustomer = (key, value) => setCustomer((current) => ({ ...current, [key]: value }));
  const fields = ORDER_SETUP_FIELDS[orderType] || ORDER_SETUP_FIELDS.WALK_IN;
  const startOrder = (event) => {
    event.preventDefault();
    onStart();
  };
  const skipWalkInDetails = () => {
    setCustomer((current) => ({ ...current, name: "Walk-in guest", phone: "" }));
    onStart();
  };

  return (
    <section className="pos-workflow-screen">
      <PosScreenHeader eyebrow="New order" title="Set up the order" detail="Choose service type first. Customer details can be added now or later." onBack={onBack} />
      <form onSubmit={startOrder}>
        <div className="pos-order-type-grid" role="radiogroup" aria-label="Order type">
          {orderTypes.map(([value, label]) => <button type="button" role="radio" aria-checked={orderType === value} className={orderType === value ? "active" : ""} onClick={() => setOrderType(value)} key={value}>{label}</button>)}
        </div>
        <div className="pos-setup-fields">
          {locations?.length > 1 ? <label><span>Location</span><select value={locationId} onChange={(event) => setLocationId(event.target.value)} required>{locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}</select></label> : null}
          {fields.map((field) => {
            const mode = setupFieldMode(orderFieldPolicy, orderType, field);
            if (mode === "HIDDEN") return null;
            const value = field.root ? tableNumber : customer[field.key] || "";
            const onChange = (event) => field.root ? setTableNumber(event.target.value) : updateCustomer(field.key, event.target.value);
            return (
              <label className={field.wide ? "wide" : ""} key={field.key}>
                <span>{field.label}{mode === "OPTIONAL" ? " (optional)" : ""}</span>
                <input type={field.type || "text"} value={value} onChange={onChange} placeholder={field.placeholder || ""} inputMode={field.inputMode} min={field.min} required={mode === "REQUIRED"} />
              </label>
            );
          })}
          {orderType === "DELIVERY" && deliveryZones.length ? (
            <label>
              <span>Delivery zone</span>
              <select value={customer.deliveryZoneId || ""} onChange={(event) => updateCustomer("deliveryZoneId", event.target.value)} required>
                <option value="">Select a delivery zone</option>
                {deliveryZones.map((zone) => <option key={zone.id} value={zone.id}>{zone.name} · {money(zone.deliveryFeeCents)}</option>)}
              </select>
            </label>
          ) : null}
          <label className="wide"><span>{orderType === "CATERING" ? "Event notes (optional)" : "Order notes (optional)"}</span><textarea value={notes} onChange={(event) => setNotes(event.target.value)} rows="3" maxLength="1000" /></label>
        </div>
        <div className="pos-workflow-actions">
          {orderType === "WALK_IN" ? <button className="button-muted" type="button" onClick={skipWalkInDetails}>Skip guest details</button> : null}
          <button className="button-primary" type="submit"><Play size={18} />Start order</button>
        </div>
      </form>
    </section>
  );
}

export function OrderEntryScreen({
  items,
  menuItemById,
  categories,
  selectedCategory,
  setSelectedCategory,
  searchQuery,
  setSearchQuery,
  cart,
  selectedCartLineId,
  setSelectedCartLineId,
  cartItemCount,
  cartTotalCents,
  mobileCartOpen,
  setMobileCartOpen,
  onAdd,
  onRepeat,
  onIncrease,
  onDecrease,
  onModify,
  onRemove,
  onClear,
  onPay,
  onSendToKitchen = null,
  addingTo = null,
  onHold,
  onHome,
  offline = false,
  saving,
  emptyTitle,
  emptyDetail,
  onImageError,
  onImageLoad,
  onFirstRender,
  onFirstMenuRender
}) {
  const firstRenderReportedRef = useRef(false);
  const firstMenuReportedRef = useRef(false);
  useLayoutEffect(() => {
    if (firstRenderReportedRef.current) return;
    firstRenderReportedRef.current = true;
    onFirstRender?.();
  }, [onFirstRender]);
  useLayoutEffect(() => {
    if (firstMenuReportedRef.current || !items.length) return;
    firstMenuReportedRef.current = true;
    onFirstMenuRender?.();
  }, [items.length, onFirstMenuRender]);
  const selectedLine = cart.find((line) => line.cartLineId === selectedCartLineId) || null;
  const selectedItem = selectedLine ? menuItemById.get(selectedLine.menuItemId) : null;
  const selectedLineCanModify = selectedItem?.posCanModify ?? canModifyPosItem(selectedItem);
  const runLineAction = (event, action) => {
    event.stopPropagation();
    action();
  };
  const activateCartLine = (line, item, canModify) => {
    setSelectedCartLineId(line.cartLineId);
    if (canModify && typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) {
      setMobileCartOpen(false);
      onModify(line, item);
    }
  };
  return (
    <section className="pos-entry-screen">
      <PosScreenHeader eyebrow={addingTo ? "Open check" : "Current order"} title={addingTo ? `Add to order ${addingTo.orderNumber}` : "Order entry"} detail={addingTo ? `${addingTo.tableNumber ? `Table ${addingTo.tableNumber}. ` : ""}Only the items you add here are sent to the kitchen.` : "Choose items, then send them to the kitchen or take payment."} onBack={onHome} />
      <div className="pos-entry-layout">
        <div className="pos-entry-menu">
          <div className="pos-entry-toolbar">
            <button className="pos-entry-mobile-home" type="button" onClick={onHome} aria-label="Return to Register Home"><ArrowLeft size={19} /></button>
            <label><Search size={18} /><span className="sr-only">Search menu</span><input value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder="Search menu" /></label>
            <select value={selectedCategory} onChange={(event) => setSelectedCategory(event.target.value)} aria-label="Menu category"><option value="all">All categories</option>{categories.map((category) => <option value={category.id} key={category.id}>{category.name}</option>)}</select>
          </div>
          <div className="pos-entry-categories" aria-label="Menu categories"><button type="button" className={selectedCategory === "all" ? "active" : ""} onClick={() => setSelectedCategory("all")}>All</button>{categories.map((category) => <button type="button" className={selectedCategory === category.id ? "active" : ""} onClick={() => setSelectedCategory(category.id)} key={category.id}>{category.name}</button>)}</div>
          <div className="pos-entry-menu-scroll">
            {items.length ? <div className="pos-entry-items">{items.map((item) => <button type="button" onClick={() => onAdd(item)} key={item.id}>{item.imageUrl ? <img src={item.imageUrl} alt="" width="72" height="72" loading="lazy" decoding="async" onLoad={() => onImageLoad?.(item.id)} onError={onImageError} /> : <span className="pos-entry-item-fallback"><Store size={22} /></span>}<span className="pos-entry-item-copy"><strong>{item.name}</strong><small>{item.categoryName || "Menu"}</small></span><b>{money(item.priceCents)}</b>{(item.posOpensCustomization ?? shouldOpenCustomization(item)) ? <em className="pos-entry-customize-badge">Customize</em> : null}</button>)}</div> : <div className="empty-state"><Store size={28} /><strong>{emptyTitle}</strong><span>{emptyDetail}</span></div>}
          </div>
          {selectedLine ? (
            <div className="pos-entry-action-dock" aria-label={`Actions for ${selectedLine.name}`}>
              <button type="button" onClick={() => onModify(selectedLine, selectedItem)} disabled={!selectedLineCanModify} title={selectedLineCanModify ? `Modify ${selectedLine.name}` : "Menu details are unavailable for this item"}><SlidersHorizontal size={17} />Modify</button>
              <button type="button" onClick={() => onRepeat(selectedLine.cartLineId)}><Repeat2 size={17} />Repeat</button>
              <div className="pos-entry-dock-quantity" aria-label={`${selectedLine.name} quantity controls`}>
                <button type="button" onClick={() => onDecrease(selectedLine.cartLineId)} aria-label={`Decrease ${selectedLine.name}`}><Minus size={17} /></button>
                <strong aria-label={`${selectedLine.name} quantity`}>{selectedLine.quantity}</strong>
                <button type="button" onClick={() => onIncrease(selectedLine.cartLineId)} aria-label={`Increase ${selectedLine.name}`}><Plus size={17} /></button>
              </div>
              <button className="pos-entry-dock-delete" type="button" onClick={() => onRemove(selectedLine.cartLineId)} aria-label={`Remove ${selectedLine.name}`} title="Remove item"><Trash2 size={17} /><span>Delete</span></button>
            </div>
          ) : null}
        </div>
        <aside className={`pos-entry-cart ${mobileCartOpen ? "open" : ""}`} aria-label="Current order">
          <div className="pos-entry-cart-head"><div><h3>Current order</h3><span>{cartItemCount} item{cartItemCount === 1 ? "" : "s"}</span></div><div><button className="button-muted pos-entry-cart-close" type="button" onClick={() => setMobileCartOpen(false)}>Close</button><button className="button-muted" type="button" onClick={onClear} disabled={!cart.length}><Trash2 size={17} />Clear</button></div></div>
          <div className="pos-entry-cart-lines" role="listbox" aria-label="Cart items">
            {cart.length ? cart.map((line) => {
              const menuItem = menuItemById.get(line.menuItemId);
              const canModify = menuItem?.posCanModify ?? canModifyPosItem(menuItem);
              return (
                <article className={selectedCartLineId === line.cartLineId ? "selected" : ""} key={line.cartLineId} role="option" tabIndex="0" aria-selected={selectedCartLineId === line.cartLineId} onClick={() => activateCartLine(line, menuItem, canModify)} onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || !["Enter", " "].includes(event.key)) return;
                  event.preventDefault();
                  setSelectedCartLineId(line.cartLineId);
                }}>
                  <div className="pos-entry-cart-line-copy">
                    <strong>{line.name}</strong>
                    <span>{money(line.priceCents)} each</span>
                    {line.modifiers?.length ? <small>{line.modifiers.map((modifier) => modifier.name).join(", ")}</small> : null}
                    {line.specialInstructions ? <small>{line.specialInstructions}</small> : null}
                  </div>
                  <div className="pos-entry-cart-actions">
                    {canModify ? <button className="pos-entry-line-action" type="button" onClick={(event) => runLineAction(event, () => onModify(line, menuItem))} aria-label={`Modify ${line.name}`}><SlidersHorizontal size={16} /><span>Modify</span></button> : null}
                    <button className="pos-entry-line-action" type="button" onClick={(event) => runLineAction(event, () => onRepeat(line.cartLineId))} aria-label={`Repeat ${line.name}`}><Repeat2 size={16} /><span>Repeat</span></button>
                    <div className="pos-entry-quantity">
                      <button type="button" onClick={(event) => runLineAction(event, () => onDecrease(line.cartLineId))} aria-label={`Decrease ${line.name}`}><Minus size={16} /></button>
                      <strong aria-label={`${line.name} quantity`}>{line.quantity}</strong>
                      <button type="button" onClick={(event) => runLineAction(event, () => onIncrease(line.cartLineId))} aria-label={`Increase ${line.name}`}><Plus size={16} /></button>
                    </div>
                    <button className="pos-entry-remove" type="button" onClick={(event) => runLineAction(event, () => onRemove(line.cartLineId))} aria-label={`Remove ${line.name}`} title="Remove item"><Trash2 size={17} /></button>
                  </div>
                </article>
              );
            }) : <div className="empty-state pos-entry-empty-cart"><ShoppingBag size={28} /><strong>Cart is empty</strong><span>Choose an item from the menu.</span></div>}
          </div>
          <div className="pos-entry-cart-footer"><div><span>Estimated subtotal</span><strong>{money(cartTotalCents)}</strong></div><div className="pos-entry-cart-footer-actions">{addingTo ? null : <button className="button-muted" type="button" onClick={onHold} disabled={!cart.length || saving || offline}><PauseCircle size={18} />Hold</button>}{onSendToKitchen ? <button className={addingTo ? "button-primary" : "button-muted"} type="button" onClick={onSendToKitchen} disabled={!cart.length || saving || offline} title={offline ? "Reconnect to send an unpaid order to the kitchen" : undefined} data-testid="send-to-kitchen"><ReceiptText size={18} />Send to Kitchen</button> : null}{addingTo ? null : <button className="button-primary" type="button" onClick={onPay} disabled={!cart.length || saving}><CreditCard size={18} />Pay</button>}</div></div>
        </aside>
      </div>
      <button className="pos-entry-mobile-summary" type="button" onClick={() => setMobileCartOpen(true)} aria-label={`View current order with ${cartItemCount} items totaling ${money(cartTotalCents)}`}>
        <span className="pos-entry-mobile-summary-copy"><small>{cartItemCount} item{cartItemCount === 1 ? "" : "s"}</small><strong>{money(cartTotalCents)}</strong></span>
        <span className="pos-entry-mobile-summary-command"><ShoppingBag size={18} />View order</span>
      </button>
    </section>
  );
}

export function OrderReviewScreen({ cart, quote, orderType, customer, notes, onEdit, onSend, onPay, onHold, offline = false, saving }) {
  const subtotal = quote?.subtotalCents ?? cart.reduce((sum, line) => sum + Number(line.priceCents || 0) * Number(line.quantity || 0), 0);
  return (
    <section className="pos-workflow-screen">
      <PosScreenHeader eyebrow={orderType.replaceAll("_", " ")} title="Review order" detail={customer?.name || "Walk-in guest"} onBack={onEdit} />
      <div className="pos-review-lines">
        {cart.map((line) => <div key={line.cartLineId || line.menuItemId}><div><strong>{line.quantity} × {line.name}</strong>{line.modifiers?.length ? <span>{line.modifiers.map((item) => item.name).join(", ")}</span> : null}{line.specialInstructions ? <span>{line.specialInstructions}</span> : null}</div><strong>{money(Number(line.priceCents || 0) * line.quantity)}</strong></div>)}
      </div>
      {notes ? <div className="pos-review-note"><strong>Order notes</strong><span>{notes}</span></div> : null}
      <dl className="pos-review-totals"><div><dt>Subtotal</dt><dd>{money(quote?.subtotalCents ?? subtotal)}</dd></div>{quote ? <><div><dt>Tax</dt><dd>{money(quote.taxCents)}</dd></div><div><dt>Delivery</dt><dd>{money(quote.deliveryFeeCents)}</dd></div></> : null}<div className="total"><dt>Total</dt><dd>{money(quote?.totalCents ?? subtotal)}</dd></div></dl>
      <div className="pos-workflow-actions split"><button className="button-muted" type="button" onClick={onHold} disabled={saving || offline}><PauseCircle size={18} />Hold</button><button className="button-muted" type="button" onClick={onSend} disabled={saving || offline}><ReceiptText size={18} />Send to Kitchen</button><button className="button-primary" type="button" onClick={onPay} disabled={saving}><CreditCard size={18} />Continue to payment</button></div>
    </section>
  );
}

export function PaymentSelectionScreen({
  quote,
  canAcceptCash,
  cashDisabledReason,
  amountReceived,
  setAmountReceived,
  saving,
  error,
  onBack,
  onCash,
  onFirstRender,
  offline = false,
  pendingSyncCount = 0,
  canAcceptCard = false,
  cardDisabledReason = "",
  tipCents = 0,
  onTip = null,
  tipsAvailable = false,
  terminalReaders = [],
  selectedReaderId = "",
  setSelectedReaderId = () => {},
  terminalStatus = "",
  onCard = null,
  onCancelCard = null,
  errorCode = "",
  onRetryQuote = null
}) {
  const [tender, setTender] = useState("CASH");
  const firstRenderReportedRef = useRef(false);
  useLayoutEffect(() => {
    if (firstRenderReportedRef.current) return;
    firstRenderReportedRef.current = true;
    onFirstRender?.();
  }, [onFirstRender]);
  const quoteReady = Boolean(quote?.id);
  // A refused total is final until something changes, so say so instead of looking busy.
  const quoteFailed = !quoteReady && !saving && Boolean(error);
  const total = Number(quote?.totalCents || 0);
  const tenderedCents = cashTenderInputToCents(amountReceived) ?? 0;
  const cashTender = cashTenderSummary(total, tenderedCents);
  const quickAmounts = quickCashTenderAmounts(total);
  const keypadRows = [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], ["00", "0", "."]];
  const enterKey = (key) => setAmountReceived((current) => applyCashKey(current, key));
  const updateAmount = (value) => {
    const normalized = normalizeCashTenderInput(value);
    if (normalized !== null) setAmountReceived(normalized);
  };
  return (
    <section className="pos-workflow-screen">
      <PosScreenHeader eyebrow="Checkout" title={tender === "CARD" ? "Card payment" : "Cash payment"} detail={tender === "CARD" ? "Send the total to a card reader and wait for the customer to pay." : "Enter the cash received and complete the sale."} onBack={onBack} />
      {onCard ? (
        <div className="pos-tender-switch" role="group" aria-label="Tender type">
          <button className={`seg ${tender === "CASH" ? "active" : ""}`} type="button" onClick={() => setTender("CASH")}><Banknote size={17} />Cash</button>
          <button className={`seg ${tender === "CARD" ? "active" : ""}`} type="button" onClick={() => setTender("CARD")}><CreditCard size={17} />Card</button>
        </div>
      ) : null}
      {error ? <div className="pos-alert" role="alert">{error}</div> : null}
      {offline ? <div className="pos-cash-connectivity" role="status"><span><WifiOff size={17} />Offline cash available</span><span>Card requires internet</span><span>Pending Sync: {pendingSyncCount}</span></div> : null}
      {!quoteReady && !quoteFailed ? <div className="pos-menu-state refreshing" role="status">{offline ? "Preparing the signed cached total..." : "Preparing the server-verified total..."}</div> : null}
      {quoteFailed ? (
        <div className="pos-menu-state denied pos-quote-failed" role="status">
          <span>{errorCode === "POS_TAX_CONFIGURATION_REQUIRED"
            ? "No payment can be taken, including cash, until the restaurant owner finishes tax setup for this location."
            : "This order has no total yet, so no payment can be taken."}</span>
          {onRetryQuote ? <button className="button-muted" type="button" onClick={onRetryQuote}>Try again</button> : null}
        </div>
      ) : null}
      <div className="pos-cash-totals" aria-label="Cash payment totals">
        <div><span>Order total</span><strong>{quoteReady ? money(total) : "..."}</strong></div>
        <div><span>Amount paid</span><strong>{money(0)}</strong></div>
        <div><span>Amount due</span><strong>{quoteReady ? money(total) : "..."}</strong></div>
      </div>
      {onTip ? (
        <div className="pos-tip-picker" aria-label="Tip">
          <div className="pos-tip-head"><span>Tip</span><strong>{money(tipCents)}</strong></div>
          <div className="pos-tip-actions">
            {[0, 15, 18, 20].map((percent) => {
              const amount = percent === 0 ? 0 : Math.round((Number(quote?.subtotalCents || 0) * percent) / 100);
              return (
                <button
                  className={`seg ${tipCents === amount && (percent > 0 || tipCents === 0) ? "active" : ""}`}
                  type="button"
                  key={percent}
                  onClick={() => onTip(amount)}
                  disabled={!tipsAvailable || Boolean(saving)}
                >
                  {percent === 0 ? "No tip" : `${percent}%`}
                </button>
              );
            })}
            <input
              className="input max-w-28"
              type="number"
              min="0"
              step="0.01"
              placeholder="Custom"
              aria-label="Custom tip amount"
              onBlur={(event) => event.target.value !== "" && onTip(Math.round(Number(event.target.value) * 100))}
              disabled={!tipsAvailable || Boolean(saving)}
            />
          </div>
          {!tipsAvailable ? <small className="pos-cash-disabled-reason">{offline ? "Tips need an internet connection." : "The tip is set before the order is sent."}</small> : null}
        </div>
      ) : null}
      {tender === "CARD" ? (
        <div className="pos-card-workspace">
          <label>
            <span>Card reader</span>
            <select value={selectedReaderId} onChange={(event) => setSelectedReaderId(event.target.value)} disabled={!terminalReaders.length || Boolean(saving)}>
              {terminalReaders.length ? null : <option value="">No reader paired</option>}
              {terminalReaders.map((reader) => <option value={reader.id} key={reader.id}>{reader.label}{reader.simulated ? " (simulated)" : ""}</option>)}
            </select>
          </label>
          {terminalStatus ? <p className="pos-card-status" role="status">{terminalStatus}</p> : null}
          <p className="pos-card-note">The customer taps, inserts or swipes on the reader. Loohar never sees the card number, and the order is marked paid only once Stripe confirms it.</p>
          <button className="button-primary" type="button" onClick={() => onCard?.()} disabled={!quoteReady || !canAcceptCard || Boolean(saving)}><CreditCard size={18} />{saving === "card" ? "Waiting for the reader..." : `Charge ${quoteReady ? money(total) : "card"}`}</button>
          {saving === "card" && onCancelCard ? <button className="button-muted" type="button" onClick={() => onCancelCard()}>Cancel on reader</button> : null}
          {!canAcceptCard && cardDisabledReason ? <small className="pos-cash-disabled-reason">{cardDisabledReason}</small> : null}
        </div>
      ) : null}
      <div className="pos-cash-workspace" hidden={tender === "CARD"}>
        <div className="pos-cash-entry">
          <div className="pos-cash-entry-head"><Banknote size={28} /><div><span>Tender type</span><strong>Cash</strong></div></div>
          <label><span>Cash received</span><input type="text" inputMode="decimal" autoComplete="off" value={amountReceived} onChange={(event) => updateAmount(event.target.value)} placeholder="0.00" aria-label="Cash received" disabled={!quoteReady} /></label>
          <div className="pos-cash-quick-actions">
            <button type="button" onClick={() => setAmountReceived(cashTenderCentsToInput(total))} disabled={!quoteReady}>Exact cash</button>
            {quickAmounts.map((amount) => <button type="button" onClick={() => setAmountReceived(cashTenderCentsToInput(amount))} disabled={!quoteReady} key={amount}>{money(amount)}</button>)}
          </div>
          <dl className="pos-cash-breakdown">
            <div><dt>Cash tendered</dt><dd>{money(cashTender.tenderedCents)}</dd></div>
            <div><dt>Cash applied</dt><dd>{money(cashTender.appliedCents)}</dd></div>
            {cashTender.covered ? <div className="change"><dt>Change due</dt><dd>{money(cashTender.changeDueCents)}</dd></div> : <div className="remaining"><dt>Remaining due</dt><dd>{money(cashTender.remainingDueCents)}</dd></div>}
          </dl>
        </div>
        <div className="pos-cash-keypad" aria-label="Cash amount keypad">
          {keypadRows.flat().map((key) => <button type="button" onClick={() => enterKey(key)} disabled={!quoteReady} key={key}>{key}</button>)}
          <button className="backspace" type="button" onClick={() => enterKey("backspace")} aria-label="Backspace" disabled={!quoteReady}><Delete size={22} />Backspace</button>
          <button className="clear" type="button" onClick={() => enterKey("clear")} disabled={!quoteReady}><X size={20} />Clear</button>
        </div>
        <button className="button-primary pos-complete-cash" type="button" onClick={() => onCash(cashTender.tenderedCents)} disabled={!quoteReady || !canAcceptCash || !cashTender.covered || saving}><Banknote size={18} />{saving ? "Processing..." : "Complete cash payment"}</button>
        {!canAcceptCash ? <small className="pos-cash-disabled-reason">{cashDisabledReason || "Cash is not available on this register."}</small> : null}
      </div>
    </section>
  );
}

export function PaymentProcessingScreen({ order, amountReceivedCents = 0, onFirstRender }) {
  const firstRenderReportedRef = useRef(false);
  useLayoutEffect(() => {
    if (firstRenderReportedRef.current) return;
    firstRenderReportedRef.current = true;
    onFirstRender?.();
  }, [onFirstRender]);
  return (
    <section className="pos-centered-screen pos-payment-processing" role="status" aria-live="polite" aria-busy="true">
      <Banknote size={52} />
      <h2>Processing payment...</h2>
      <p>Confirming this cash transaction securely.</p>
      <dl className="pos-payment-summary">
        <div><dt>Order</dt><dd>{order?.orderNumber || "Current order"}</dd></div>
        <div><dt>Cash received</dt><dd>{money(amountReceivedCents)}</dd></div>
      </dl>
    </section>
  );
}

export function PaymentResultScreen({ success, order, changeDueCents, amountPaidCents = 0, cashTenderedCents = 0, paymentMethod = "Cash", message, onComplete, onRetry, onFirstRender, onReceipt = null }) {
  const firstRenderReportedRef = useRef(false);
  useLayoutEffect(() => {
    if (firstRenderReportedRef.current) return;
    firstRenderReportedRef.current = true;
    onFirstRender?.();
  }, [onFirstRender]);
  return (
    <section className={`pos-centered-screen pos-payment-result ${success ? "success" : "failure"}`} role="status">
      {success ? <CheckCircle2 size={52} /> : <CreditCard size={52} />}
      <h2>{success ? "Payment complete" : "Payment needs attention"}</h2>
      <p>{message || (success ? `${order?.orderNumber || "Order"} is ready for its final receipt.` : "No payment was recorded. Choose a payment method and try again.")}</p>
      {success ? <><dl className="pos-payment-summary"><div><dt>Order</dt><dd>{order?.orderNumber || order?.id || "Order"}</dd></div><div><dt>Payment method</dt><dd>{paymentMethod}</dd></div><div><dt>Cash received</dt><dd>{money(cashTenderedCents)}</dd></div><div><dt>Amount paid</dt><dd>{money(amountPaidCents)}</dd></div></dl><p className="pos-change-callout">Change due <strong>{money(changeDueCents)}</strong></p></> : null}
      {success && onReceipt ? <button className="button-muted" type="button" onClick={onReceipt}><ReceiptText size={18} />View receipt</button> : null}
      <button className="button-primary" type="button" onClick={success ? onComplete : onRetry}>{success ? "Done" : "Try another method"}</button>
    </section>
  );
}

// How much of a cash sale can still be handed back, from the refund rows the server sent.
export function cashRefundableCents(order) {
  const payment = order?.restaurantOrderPayment;
  if (payment?.provider !== "MANUAL" || payment.quoteJson?.source !== "POS_CASH" || !["PAID", "PARTIALLY_REFUNDED"].includes(payment.status)) return 0;
  const held = (payment.refunds || []).filter((refund) => ["PENDING", "SUCCEEDED"].includes(refund.status)).reduce((sum, refund) => sum + refund.amountCents, 0);
  return Math.max(0, payment.totalCents - held);
}

// Above the manager limit the owner confirms with their authenticator. Not needed otherwise.
function OwnerCodeField({ value, onChange }) {
  return <label><span>Authenticator code (only needed above the manager limit)</span><input inputMode="numeric" autoComplete="one-time-code" maxLength={12} value={value} onChange={(event) => onChange(event.target.value.trim())} aria-label="Authenticator code" data-testid="owner-code" /></label>;
}

function CashRefundPanel({ order, onRefund, onClose, ownerStepUp = false }) {
  const [mfaCode, setMfaCode] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [handedBack, setHandedBack] = useState(false);
  const [kind, setKind] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const remaining = refundableCents(order);
  const card = saleTender(order) === "CARD";
  const wholeSaleOpen = !card && remaining === order.restaurantOrderPayment.totalCents;
  const cents = kind ? remaining : /^\d+(\.\d{0,2})?$/.test(amount.trim()) ? Math.round(Number(amount) * 100) : 0;
  const ready = cents > 0 && cents <= remaining && reason.trim().length >= 3 && (card || handedBack) && !busy;
  async function submit(event) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    const failure = await onRefund(order, cents, reason.trim(), kind || null, mfaCode);
    setMfaCode("");
    setBusy(false);
    if (failure) setError(failure);
  }
  return (
    <form className="pos-reader-settings pos-refund-form" onSubmit={submit} aria-label={`${card ? "Card" : "Cash"} refund for ${order.orderNumber}`} data-testid="refund-form">
      <div>
        <strong>{card ? "Card" : "Cash"} refund · {order.orderNumber}</strong>
        <span>Paid {money(order.restaurantOrderPayment.totalCents)}. Up to {money(remaining)} can still be refunded. The original sale is kept.</span>
      </div>
      {card ? <small data-testid="refund-card-note">The money goes back to the customer's original card. The card company may take several days to show it, and the refund stays pending until it confirms.</small> : null}
      {!card ? <label><span>What is this?</span>
        <select value={kind} onChange={(event) => setKind(event.target.value)} aria-label="Type of refund">
          <option value="">Refund (whole or part)</option>
          {wholeSaleOpen ? <option value="VOID_ENTERED_IN_ERROR">Void: sale rung up in error (returns the whole sale)</option> : null}
          {wholeSaleOpen ? <option value="DUPLICATE_PAYMENT">Duplicate payment (returns the whole sale)</option> : null}
        </select>
      </label> : null}
      {kind ? <small>The whole sale, {money(remaining)}, is returned and recorded as a correction.</small> : null}
      <label><span>Refund amount</span><input type="number" inputMode="decimal" min="0.01" step="0.01" value={kind ? (remaining / 100).toFixed(2) : amount} disabled={Boolean(kind)} onChange={(event) => setAmount(event.target.value)} aria-label="Refund amount" data-testid="refund-amount" /></label>
      <button className="button-muted" type="button" disabled={Boolean(kind)} onClick={() => setAmount((remaining / 100).toFixed(2))}>Use full {money(remaining)}</button>
      <label><span>Reason</span><input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} aria-label="Refund reason" placeholder="e.g. item returned" data-testid="refund-reason" /></label>
      {!card ? <label className="checkbox-row"><input type="checkbox" data-testid="refund-handed-back" checked={handedBack} onChange={(event) => setHandedBack(event.target.checked)} /><span>I am handing this cash to the customer from the drawer</span></label> : null}
      {cents > remaining ? <small className="pos-cash-disabled-reason">That is more than can still be refunded.</small> : null}
      {ownerStepUp ? <OwnerCodeField value={mfaCode} onChange={setMfaCode} /> : null}
      {error ? <div className="pos-alert" role="alert">{error}</div> : null}
      <div className="pos-workflow-actions">
        <button className="button-danger" type="submit" disabled={!ready} data-testid="refund-submit">{busy ? "Recording..." : cents > 0 ? `Refund ${money(cents)}` : "Refund"}</button>
        <button className="button-muted" type="button" onClick={onClose} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

function VoidOrderPanel({ order, onVoid, onClose, ownerStepUp = false }) {
  const [reason, setReason] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = reason.trim().length >= 3 && !busy;
  async function submit(event) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    const failure = await onVoid(order, reason.trim(), mfaCode);
    setMfaCode("");
    setBusy(false);
    if (failure) setError(failure);
  }
  return (
    <form className="pos-reader-settings pos-refund-form" onSubmit={submit} aria-label={`Void order ${order.orderNumber}`} data-testid="void-form">
      <div>
        <strong>Void order · {order.orderNumber}</strong>
        <span>Nothing has been paid on this order ({money(order.totalCents)}). Voiding cancels it and removes it from the kitchen. The order stays on record.</span>
      </div>
      <label><span>Reason</span><input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} aria-label="Void reason" placeholder="e.g. guest left before paying" data-testid="void-reason" /></label>
      {ownerStepUp ? <OwnerCodeField value={mfaCode} onChange={setMfaCode} /> : null}
      {error ? <div className="pos-alert" role="alert">{error}</div> : null}
      <div className="pos-workflow-actions">
        <button className="button-danger" type="submit" disabled={!ready} data-testid="void-submit">{busy ? "Recording..." : "Void order"}</button>
        <button className="button-muted" type="button" onClick={onClose} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

export function PosOrdersScreen({ title, eyebrow, orders, emptyText, onBack, onRecall, onSelect, onRefund = null, onSearch = null, approval = null, onVoid = null, onAddItems = null, onPayCheck = null, onSaveTable = null, onSaveInstructions = null, onCancelCardAttempt = null, ownerStepUp = false }) {
  const [editOrderId, setEditOrderId] = useState("");
  const [cardPending, setCardPending] = useState(null);
  const [pending, setPending] = useState(null);
  const [refundOrderId, setRefundOrderId] = useState("");
  const [voidOrderId, setVoidOrderId] = useState("");
  const [searchText, setSearchText] = useState("");
  const [found, setFound] = useState(null);
  const [searchError, setSearchError] = useState("");
  const [done, setDone] = useState("");
  const listed = found || orders;
  const refunding = listed?.find((order) => order.id === refundOrderId) || null;
  const voiding = listed?.find((order) => order.id === voidOrderId) || null;
  const editing = listed?.find((order) => order.id === editOrderId) || null;
  async function search(event) {
    event.preventDefault();
    setSearchError("");
    setRefundOrderId("");
    if (!searchText.trim()) { setFound(null); return; }
    try {
      setFound(await onSearch(searchText.trim()));
    } catch (failure) {
      setSearchError(failure?.message || "The search failed.");
    }
  }
  async function refund(order, amountCents, reason, kind = null, mfaCode = "") {
    // A cashier never refunds alone: ask the manager first, then send the refund with that sign-off.
    if (approval) {
      setPending({ order, amountCents, reason, kind });
      setRefundOrderId("");
      return "";
    }
    const result = await onRefund(order, amountCents, reason, kind, null, mfaCode);
    if (result.error) return result.error;
    return finished(order, amountCents, result.pending);
  }
  async function voidUnpaid(order, reason, mfaCode = "") {
    if (approval) {
      setPending({ order, amountCents: order.totalCents, reason, kind: null, isVoid: true });
      setVoidOrderId("");
      return "";
    }
    const result = await onVoid(order, reason, null, mfaCode);
    if (result.cardAttemptPending) setCardPending(order);
    if (result.error) return result.error;
    return finishedVoid(order);
  }
  async function cancelCardAttempt() {
    const failure = await onCancelCardAttempt(cardPending);
    setCardPending(null);
    setSearchError(failure || "");
    if (!failure) setDone("The card payment was cancelled on the reader. You can void the order now.");
  }
  async function finishedVoid(order) {
    setCardPending(null);
    setVoidOrderId("");
    setDone(`${order.orderNumber} is voided and removed from the kitchen.`);
    return "";
  }
  async function approveAndRefund(manager) {
    const { order, amountCents, reason, kind } = pending;
    const signed = await approval.approve({ order, amountCents, kind, reason, ...manager });
    if (signed.error) return signed.error;
    const result = pending.isVoid ? await onVoid(order, reason, signed.approvalId) : await onRefund(order, amountCents, reason, kind, signed.approvalId);
    if (result.cardAttemptPending) setCardPending(order);
    if (result.error) return result.error;
    setPending(null);
    return pending.isVoid ? finishedVoid(order) : finished(order, amountCents, result.pending);
  }
  async function finished(order, amountCents, isPending = false) {
    setRefundOrderId("");
    setDone(refundDoneMessage({ order, amountCents, pending: isPending, money }));
    if (found) setFound(await onSearch(searchText.trim()).catch(() => null));
    return "";
  }
  return (
    <section className="pos-workflow-screen">
      <PosScreenHeader eyebrow={eyebrow} title={title} onBack={onBack} />
      {onSearch ? (
        <form className="pos-order-search" onSubmit={search}>
          <input value={searchText} maxLength={60} onChange={(event) => setSearchText(event.target.value)} aria-label="Find an order by number" placeholder="Order number, any date" />
          <button className="button-muted" type="submit">Find order</button>
          {found ? <button className="button-muted" type="button" onClick={() => { setFound(null); setSearchText(""); }}>Show today</button> : null}
        </form>
      ) : null}
      {searchError ? <div className="pos-alert" role="alert">{searchError}</div> : null}
      {done ? <div className="success-box" role="status" data-testid="refund-done">{done}</div> : null}
      {pending ? <ManagerApproval
        request={{ orderNumber: pending.order.orderNumber, operation: operationLabel({ order: pending.order, kind: pending.kind }), amount: money(pending.amountCents), paymentMethod: pending.isVoid ? "Not paid" : saleTender(pending.order) === "CARD" ? "Card" : "Cash", employee: approval.employeeName, reason: pending.reason }}
        loadApprovers={approval.loadApprovers} onApprove={approveAndRefund} onCancel={() => setPending(null)} /> : null}
      {cardPending && onCancelCardAttempt ? <div className="pos-alert" role="alert">A card payment is still open for {cardPending.orderNumber}. <button className="button-muted" type="button" onClick={cancelCardAttempt} data-testid="cancel-card-attempt">Cancel card payment on reader</button></div> : null}
      {editing && onSaveTable ? <OpenCheckPanel key={editing.id} order={editing} onSaveTable={onSaveTable} onSaveInstructions={onSaveInstructions} onClose={() => setEditOrderId("")} /> : null}
      {voiding ? <VoidOrderPanel key={voiding.id} order={voiding} onVoid={voidUnpaid} onClose={() => setVoidOrderId("")} ownerStepUp={ownerStepUp} /> : null}
      {refunding ? <CashRefundPanel key={refunding.id} order={refunding} onRefund={refund} onClose={() => setRefundOrderId("")} ownerStepUp={ownerStepUp} /> : null}
      <div className="pos-order-list">
        {listed?.length ? listed.map((order) => <article key={order.id} data-testid={`order-row-${order.orderNumber}`}><div><strong>{order.orderNumber || order.name || "Order"}</strong><span>{order.customer?.name || order.customerJson?.name || "Walk-in guest"} · {order.status || "HELD"}</span>{order.fulfillmentStatus ? <span data-testid="order-statuses">{checkStatusLine(order)}</span> : null}<span>{order.createdAt ? new Date(order.createdAt).toLocaleString() : ""}</span></div><strong>{order.totalCents == null ? "" : money(order.totalCents)}</strong>{onRecall ? <button className="button-muted" type="button" onClick={() => onRecall(order)}>Recall</button> : null}{onAddItems && canAddToCheck(order) ? <button className="button-muted" type="button" onClick={() => onAddItems(order)} data-testid="order-add-items">Add items</button> : null}{onPayCheck && canPayCheck(order) ? <button className="button-primary" type="button" onClick={() => onPayCheck(order)} data-testid="order-pay">Take payment</button> : null}{onSaveTable && canAddToCheck(order) ? <button className="button-muted" type="button" onClick={() => { setDone(""); setEditOrderId(order.id); }} data-testid="order-edit">Table and notes</button> : null}{onSelect ? <button className="button-muted" type="button" onClick={() => onSelect(order)}>Open</button> : null}{onRefund && refundableCents(order) > 0 ? <button className="button-muted" type="button" onClick={() => { setDone(""); setVoidOrderId(""); setRefundOrderId(order.id); }} data-testid="order-refund">{saleTender(order) === "CARD" ? "Refund card" : "Refund cash"}</button> : null}{onVoid && isVoidableUnpaid(order) ? <button className="button-muted" type="button" onClick={() => { setDone(""); setRefundOrderId(""); setVoidOrderId(order.id); }} data-testid="order-void">Void order</button> : null}{hasPendingRefund(order) ? <span className="status-pill" data-testid="order-refund-pending">Refund pending</span> : null}</article>) : <div className="empty-state"><ReceiptText size={28} /><strong>{found ? "No order with that number at this location." : emptyText}</strong></div>}
      </div>
    </section>
  );
}

export function ShiftManagementScreen({ shift, drawer, openingCashCents, setOpeningCashCents, saving, onOpen, onClose, onBack }) {
  // Blank for every shift on purpose: the cashier types what they counted. The screen stays mounted
  // between shifts, so the entry is tied to the shift it was typed for.
  const [entry, setEntry] = useState({ shiftId: null, value: "" });
  const countedCash = entry.shiftId === shift?.id ? entry.value : "";
  // The result stays until the cashier leaves this screen or opens another shift. A shortage must not
  // disappear with a passing message.
  const [closeResult, setCloseResult] = useState("");
  const closeShift = async () => {
    setCloseResult("");
    setCloseResult((await onClose(countedCashCents)) || "");
  };
  const openShift = () => {
    setCloseResult("");
    onOpen();
  };
  const countedCashCents = /^\d+(\.\d{0,2})?$/.test(countedCash.trim()) ? Math.round(Number(countedCash) * 100) : null;
  return (
    <section className="pos-workflow-screen">
      <PosScreenHeader eyebrow="Cash control" title="Shift workspace" detail={shift?.status === "OPEN" ? `Opened ${new Date(shift.openedAt).toLocaleString()}` : "No shift is open on this register."} onBack={onBack} />
      <div className="pos-shift-card"><Clock size={30} /><dl><div><dt>Status</dt><dd>{shift?.status || "CLOSED"}</dd></div><div><dt>Drawer</dt><dd>{drawer?.name || "No cash drawer"}</dd></div><div><dt>Current balance</dt><dd>{money(drawer?.currentBalanceCents)}</dd></div></dl></div>
      {!drawer ? <div className="error-box" role="alert">No cash drawer is assigned to this register. Cash cannot be taken until a manager assigns one.</div> : null}
      {!shift && drawer ? <label className="pos-cash-input"><span>Opening cash</span><input type="number" min="0" step="0.01" value={(openingCashCents / 100).toFixed(2)} onChange={(event) => setOpeningCashCents(Math.round(Number(event.target.value || 0) * 100))} /></label> : null}
      {shift ? <label className="pos-cash-input"><span>Counted cash in drawer</span><input type="number" inputMode="decimal" min="0" step="0.01" placeholder="Count the drawer, then enter the total" data-testid="shift-counted-cash" value={countedCash} onChange={(event) => setEntry({ shiftId: shift.id, value: event.target.value })} /></label> : null}
      {!shift && closeResult ? <div className="success-box" role="status">{closeResult}</div> : null}
      <div className="pos-workflow-actions">{shift ? <button className="button-danger" type="button" onClick={closeShift} disabled={saving || countedCashCents === null} data-testid="shift-close">Close shift</button> : <button className="button-primary" type="button" onClick={openShift} disabled={saving} data-testid="shift-open">Open shift</button>}</div>
    </section>
  );
}

// Offline cash sales the server would not accept. The money is already in the drawer, so nothing is
// deleted here: a manager either retries the sale or records how it was handled.
export function OfflineReviewScreen({ records = [], saving, note = "", setNote = () => {}, selectedId = "", setSelectedId = () => {}, onRetry = null, onResolve = null, onBack }) {
  const selected = records.find((record) => record.localTransactionId === selectedId) || null;
  return (
    <section className="pos-workflow-screen">
      <PosScreenHeader eyebrow="Cash control" title="Offline sales needing review" detail={records.length ? `${records.length} offline sale${records.length === 1 ? "" : "s"} could not be sent to the server.` : "Every offline sale has been sent to the server."} onBack={onBack} />
      {!records.length ? <div className="empty-state"><CheckCircle2 size={28} /><strong>Nothing to review</strong></div> : null}
      <div className="pos-order-list">
        {records.map((record) => (
          <article key={record.localTransactionId}>
            <div>
              <strong>{money(record.orderSnapshot?.totalCents)}</strong>
              <span>{record.createdAt ? new Date(record.createdAt).toLocaleString() : "Offline sale"}</span>
              <span>{record.lastSyncError || "The server did not accept this sale."}</span>
            </div>
            <button className={`button-muted ${selectedId === record.localTransactionId ? "active" : ""}`} type="button" onClick={() => setSelectedId(record.localTransactionId)} disabled={Boolean(saving)}>Review</button>
          </article>
        ))}
      </div>
      {selected ? (
        <div className="pos-reader-settings">
          <div>
            <strong>{money(selected.orderSnapshot?.totalCents)} taken offline</strong>
            <span>{selected.lastSyncErrorCode ? `${selected.lastSyncErrorCode}: ` : ""}{selected.lastSyncError || "The server did not accept this sale."}</span>
          </div>
          <label><span>What happened to this sale?</span><input value={note} onChange={(event) => setNote(event.target.value)} placeholder="e.g. rung up again on this register" aria-label="Resolution note" /></label>
          <div className="pos-workflow-actions">
            <button className="button-primary" type="button" onClick={() => onRetry?.(selected)} disabled={Boolean(saving)}>{saving === "offline-retry" ? "Retrying..." : "Try sending again"}</button>
            <button className="button-muted" type="button" onClick={() => onResolve?.(selected, note)} disabled={Boolean(saving) || note.trim().length < 3}>Mark handled</button>
          </div>
          <small className="pos-cash-disabled-reason">The cash stays counted in this shift either way. Marking it handled keeps the record and your note for the end-of-day count.</small>
        </div>
      ) : null}
    </section>
  );
}

export function RegisterSettingsScreen({ device, deviceForm, setDeviceForm, locations, saving, ownerOperator, pinConfigured, pinValue, setPinValue, currentPinValue = "", setCurrentPinValue = () => {}, onSavePin, onRegister, onKiosk, onBack, terminalReaders = [], readerForm = { registrationCode: "", label: "" }, setReaderForm = () => {}, onPairReader = null, onRemoveReader = null }) {
  return (
    <section className="pos-workflow-screen">
      <PosScreenHeader eyebrow={ownerOperator ? "Manager workspace" : "Your register access"} title={ownerOperator ? "Register settings" : "Register PIN"} detail={ownerOperator ? "Device, location, lock, payment, and kiosk controls stay outside order entry." : "Your PIN unlocks this register for you. Only you should know it."} onBack={device ? onBack : null} />
      {/* Loohar's apps are installed from loohar.com rather than a store, so a restaurant running the
          register in a browser has no way to discover that a dedicated app exists. Shown only there:
          inside the app it would be an invitation to install what you are already using. */}
      {!isNativeApp() ? (
        <div className="pos-notice">
          <MonitorCog size={20} aria-hidden="true" />
          <div>
            <strong>Use the Loohar POS app on this device</strong>
            <span>
              Android tablets and phones run the register better than a browser tab.{" "}
              <a href="https://loohar.com/download" target="_blank" rel="noreferrer">Download the app</a>.
            </span>
          </div>
        </div>
      ) : null}
      {!ownerOperator && !device ? <div className="pos-notice warn"><Settings2 size={20} /><div><strong>Manager permission required</strong><span>Ask a restaurant owner or manager to configure this register.</span></div></div> : null}
      {ownerOperator || !device ? (
      <form className="pos-settings-grid" onSubmit={onRegister}>
        <label><span>Register name</span><input value={deviceForm.name} onChange={(event) => setDeviceForm((current) => ({ ...current, name: event.target.value }))} disabled={!ownerOperator} /></label>
        <label><span>Register type</span><select value={deviceForm.deviceType} onChange={(event) => setDeviceForm((current) => ({ ...current, deviceType: event.target.value }))} disabled={!ownerOperator}><option value="MAIN_TERMINAL">Main terminal</option><option value="POS_KIOSK">Customer kiosk</option><option value="APPROVED_MOBILE">Approved mobile</option><option value="KITCHEN_DISPLAY">Kitchen display</option><option value="MANAGER_DEVICE">Manager device</option></select></label>
        {locations?.length ? <label><span>Location</span><select value={deviceForm.locationId || ""} onChange={(event) => setDeviceForm((current) => ({ ...current, locationId: event.target.value || null }))} disabled={!ownerOperator}><option value="">Primary location</option>{locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}</select></label> : null}
        <label className="checkbox-row"><input type="checkbox" checked={deviceForm.cardPaymentsEnabled} onChange={(event) => setDeviceForm((current) => ({ ...current, cardPaymentsEnabled: event.target.checked }))} disabled={!ownerOperator} />Card terminal enabled</label>
        {ownerOperator ? <button className="button-primary" type="submit" disabled={saving}>{device ? "Update register" : "Register this device"}</button> : null}
      </form>
      ) : null}
      {device ? <div className="pos-pin-settings"><div><strong>Your register PIN</strong><span>{pinConfigured ? "A PIN is configured for your employee account." : "Set a 6–8 digit PIN before unlocking this register."}</span></div>{pinConfigured ? <input type="password" inputMode="numeric" autoComplete="current-password" value={currentPinValue} onChange={(event) => setCurrentPinValue(event.target.value.replace(/\D/g, "").slice(0, 8))} aria-label="Current register PIN" placeholder="Current PIN" /> : null}<input type="password" inputMode="numeric" autoComplete="new-password" value={pinValue} onChange={(event) => setPinValue(event.target.value.replace(/\D/g, "").slice(0, 8))} aria-label="New register PIN" placeholder="6–8 digits" /><button className="button-muted" type="button" onClick={onSavePin} disabled={saving || pinValue.length < 6 || (pinConfigured && currentPinValue.length < 4)}>Save PIN</button></div> : null}
      {device && ownerOperator && onPairReader ? (
        <div className="pos-reader-settings">
          <div><strong>Card readers</strong><span>Pair a Stripe Terminal reader to take card payments at this register. Enter the pairing code shown on the reader.</span></div>
          <ul className="pos-reader-list">
            {terminalReaders.length ? terminalReaders.map((reader) => (
              <li key={reader.id}>
                <span>{reader.label}{reader.simulated ? " (simulated)" : ""}</span>
                {onRemoveReader ? <button className="button-muted" type="button" onClick={() => onRemoveReader(reader)} disabled={saving}>Remove</button> : null}
              </li>
            )) : <li><span>No reader paired yet.</span></li>}
          </ul>
          <div className="pos-reader-pair">
            <input value={readerForm.registrationCode} onChange={(event) => setReaderForm((current) => ({ ...current, registrationCode: event.target.value }))} placeholder="Pairing code" aria-label="Reader pairing code" />
            <input value={readerForm.label} onChange={(event) => setReaderForm((current) => ({ ...current, label: event.target.value }))} placeholder="Label, e.g. Front counter" aria-label="Reader label" />
            <button className="button-muted" type="button" onClick={() => onPairReader()} disabled={saving || !readerForm.registrationCode.trim()}><CreditCard size={18} />Pair reader</button>
          </div>
        </div>
      ) : null}
      {device && ownerOperator ? <button className="button-muted" type="button" onClick={onKiosk}><MonitorCog size={18} />{device.kioskModeEnabled ? "Review kiosk lock" : "Configure kiosk mode"}</button> : null}
    </section>
  );
}

export function OrderCompleteScreen({ order, onHome, onNewOrder, onPrint, printLabel = "Print Guest Check" }) {
  return (
    <section className="pos-centered-screen success">
      <CheckCircle2 size={52} />
      <h2>Order complete</h2>
      <p>{order?.orderNumber || "The order"} has been committed through the canonical order workflow.</p>
      <div className="pos-workflow-actions">{onPrint ? <button className="button-muted" type="button" onClick={onPrint}><ReceiptText size={18} />{printLabel}</button> : null}<button className="button-primary" type="button" onClick={onNewOrder}>New order</button><button className="button-muted" type="button" onClick={onHome}>Register home</button></div>
    </section>
  );
}

export function RecoveryScreen({ title = "Register recovery", message, developmentHint = "", retrying = false, onRetry, onLock }) {
  return (
    <section className="pos-centered-screen failure" role="alert">
      <RefreshCw size={42} />
      <h2>{title}</h2>
      <p>{message || "The last action could not be confirmed. Retry safely before creating another payment or order."}</p>
      {developmentHint ? <small className="pos-recovery-development-hint">{developmentHint}</small> : null}
      <div className="pos-workflow-actions"><button className="button-primary" type="button" onClick={onRetry} disabled={retrying}>{retrying ? "Connecting..." : "Retry"}</button><button className="button-muted" type="button" onClick={onLock}>Lock register</button></div>
    </section>
  );
}

export function CashierBadge({ user }) {
  return <span className="pos-cashier-badge"><UserRound size={16} />{user?.name || user?.email || "Cashier"}</span>;
}
