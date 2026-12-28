import { redirect } from "next/navigation";

export default function SignInError() {
  redirect("/login");
}
